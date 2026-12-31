import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  installExtractedAdapter,
  removeBundledAdapters,
} from "../integration/adapter/package.ts";

const root = resolve(import.meta.dir, "..");
const parent = realpathSync(tmpdir());
const work = mkdtempSync(join(parent, "osi-external-adapter-"));
const consumer = join(work, "consumer");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(GIT_|OPENCODE_|NODE_PATH$|NODE_OPTIONS$|BUN_OPTIONS$)/.test(key))
    delete env[key];
}
env.OPENCODE_MEMORY_DIR = join(work, "memory");
env.OPENCODE_COMMANDS_DIR = join(work, "commands");

async function run(label: string, args: string[], cwd = consumer) {
  const process = Bun.spawn(args, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 300_000,
    killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  assert.equal(
    code,
    0,
    `${label} (${process.signalCode ?? code})\n${stdout}\n${stderr}`,
  );
  console.log(`${label}: passed`);
  return stdout;
}

// Pack from separate clean trees so a stale build cannot hide a skipped hook.
async function pack(tool: "bun" | "npm") {
  const stage = join(work, tool);
  mkdirSync(stage);
  for (const file of ["package.json", ".gitignore", ...manifest.files]) {
    if (!/^dist(?:[\\/]|$)/.test(file))
      cpSync(join(root, file), join(stage, file), { recursive: true });
  }
  assert(!existsSync(join(stage, "dist")));
  const path = join(stage, `${manifest.name}-${manifest.version}.tgz`);
  const output = await run(
    `Pack with ${tool}`,
    tool === "bun"
      ? [process.execPath, "pm", "pack"]
      : ["npm", "pack", "--json"],
    stage,
  );
  if (tool === "npm")
    assert.equal(
      JSON.parse(output)[0].filename,
      `${manifest.name}-${manifest.version}.tgz`,
    );
  const files = await new Bun.Archive(
    await Bun.file(path).arrayBuffer(),
  ).files();
  const metadata = files.get("package/package.json");
  assert(metadata, `${tool} omitted package.json`);
  const pkg = await metadata.json();
  assert.deepEqual(pkg.exports, manifest.exports);
  const shipped = new Map<string, string>();
  const built = new Bun.Glob("dist/**/*").scanSync({
    cwd: stage,
    onlyFiles: true,
  });
  for (const name of [
    ...Array.from(built, (path) => path.replaceAll("\\", "/")),
    "command/repo-init.md",
    "command/memory-report.md",
  ]) {
    const file = files.get(`package/${name}`);
    assert(file?.size, `${tool} omitted ${name}`);
    shipped.set(
      name,
      createHash("sha256")
        .update(await file.bytes())
        .digest("hex"),
    );
  }
  return { path, shipped };
}

try {
  mkdirSync(consumer);
  for (const project of ["project", "other"]) mkdirSync(join(work, project));
  const { path: tarball, shipped } = await pack("npm");
  assert.deepEqual((await pack("bun")).shipped, shipped);
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "external-memory-adapter-fixture",
      private: true,
      type: "module",
      dependencies: { "opencode-self-improvement": `file:${tarball}` },
      devDependencies: {
        typescript: manifest.devDependencies.typescript,
        "@types/node": "24.10.1",
      },
    }),
  );
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: ["node"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
      },
      include: ["consumer.ts", "type-closure.ts", "shared-store.ts"],
    }),
  );
  const fixture = join(root, "integration/adapter/fixtures/api-0.1.0");
  const source = readFileSync(join(fixture, "consumer.ts"), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
  assert.equal(
    createHash("sha256").update(source).digest("hex"),
    readFileSync(join(fixture, "consumer.sha256"), "utf8").trim(),
    "The API baseline fixture changed; retain old fixtures when evolving the contract",
  );
  copyFileSync(join(fixture, "consumer.ts"), join(consumer, "consumer.ts"));
  copyFileSync(
    join(root, "integration/adapter/type-closure.ts"),
    join(consumer, "type-closure.ts"),
  );
  copyFileSync(
    join(root, "integration/adapter/shared-store.ts"),
    join(consumer, "shared-store.ts"),
  );
  await run("Install consumer dependencies", [
    process.execPath,
    "install",
    "--ignore-scripts",
  ]);
  const installed = join(consumer, "node_modules/opencode-self-improvement");
  assert.equal(realpathSync(installed), installed);
  for (const name of ["@opencode/plugin", "tsx"])
    assert.equal(existsSync(join(consumer, "node_modules", name)), false, name);
  await run("Typecheck public API with Node-only types", [
    process.execPath,
    join(consumer, "node_modules/typescript/bin/tsc"),
    "--project",
    "tsconfig.json",
  ]);
  copyFileSync(
    join(root, "integration/adapter/node-consumer.mjs"),
    join(consumer, "node-consumer.mjs"),
  );
  for (const [runtime, command] of [
    ["Bun", [process.execPath, "consumer.ts"]],
    ["Node", ["node", "node-consumer.mjs"]],
  ] as const) {
    env.OPENCODE_MEMORY_DIR = join(work, `${runtime}-memory`);
    for (const mode of ["write", "read", "foreign"]) {
      await run(`Fresh ${runtime} process ${mode}`, [
        ...command,
        mode,
        join(work, mode === "foreign" ? "other" : "project"),
      ]);
    }
    const evidence = join(env.OPENCODE_MEMORY_DIR, "evidence");
    const loads = readdirSync(evidence)
      .filter((file) => file.endsWith(".logfmt"))
      .flatMap((file) => readFileSync(join(evidence, file), "utf8").split("\n"))
      .filter((line) => line.startsWith("ev=plugin_load "));
    assert.equal(loads.length, 3);
    for (const line of loads)
      assert(line.includes(` version=${manifest.version} `));
  }
  // Separate smoke stores cannot catch runtimes that disagree on file names.
  env.OPENCODE_MEMORY_DIR = join(work, "shared-memory");
  const bun = [process.execPath, "shared-store.ts"];
  const node = ["node", "shared-store.ts"];
  await run("Bun writes project and global memories", [...bun, "write", work]);
  await run("Node reads both and writes its own pair", [
    ...node,
    "exchange",
    work,
  ]);
  await run("Restarted Bun reads all four memories", [...bun, "restart", work]);
  await run("Foreign project reads only global memories", [
    ...bun,
    "foreign",
    work,
  ]);

  const adapters = [];
  const consumerAlias = join(work, "consumer-alias");
  symlinkSync(
    consumer,
    consumerAlias,
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.notEqual(realpathSync(consumerAlias), consumerAlias);
  try {
    for (const adapter of ["opencode"] as const) {
      adapters.push(
        await installExtractedAdapter({
          adapter,
          consumer: consumerAlias,
          engineTarball: tarball,
          env,
        }),
      );
      assert.equal(
        adapters.at(-1)?.installed,
        join(consumer, "node_modules", `osi-external-${adapter}`),
      );
    }
  } finally {
    unlinkSync(consumerAlias);
  }
  // Host SDKs are needed to typecheck the real adapter, not to load the engine.
  const sdkNames = [
    "@opencode/plugin",
    "@opentui/core",
    "@opentui/solid",
    "solid-js",
  ];
  await run("Install native SDK types", [
    process.execPath,
    "add",
    "--dev",
    "--ignore-scripts",
    `@types/bun@${manifest.devDependencies["@types/bun"]}`,
    ...sdkNames.map((name) => `${name}@${manifest.devDependencies[name]}`),
  ]);
  removeBundledAdapters(consumer);
  const config = await Bun.file(join(consumer, "tsconfig.json")).json();
  config.compilerOptions.module = "ESNext";
  config.compilerOptions.moduleResolution = "bundler";
  config.compilerOptions.types = ["bun"];
  config.compilerOptions.jsx = "preserve";
  config.compilerOptions.jsxImportSource = "@opentui/solid";
  config.include.push(
    ...adapters.map(({ name }) => `node_modules/${name}/src/**/*`),
    "reject-version.ts",
  );
  copyFileSync(
    join(root, "integration/adapter/reject-version.ts"),
    join(consumer, "reject-version.ts"),
  );
  await Bun.write(join(consumer, "tsconfig.json"), JSON.stringify(config));
  await run("Typecheck the extracted OpenCode adapter including its TUI", [
    process.execPath,
    join(consumer, "node_modules/typescript/bin/tsc"),
    "--project",
    "tsconfig.json",
  ]);
  // Fault injection is confined to the installed fixture, then loaded in a fresh process.
  const versionFile = join(installed, "src/host/api-version.ts");
  const versionSource = readFileSync(versionFile, "utf8");
  assert(versionSource.includes('ADAPTER_API_VERSION = "0.1.0"'));
  // Package managers may hardlink installs to their cache; replace this inode first.
  const cachedVersion = join(work, "cached-version.ts");
  linkSync(versionFile, cachedVersion);
  unlinkSync(versionFile);
  writeFileSync(
    versionFile,
    versionSource.replace(
      'ADAPTER_API_VERSION = "0.1.0"',
      'ADAPTER_API_VERSION = "0.2.0"',
    ),
  );
  assert.equal(readFileSync(cachedVersion, "utf8"), versionSource);
  env.OPENCODE_MEMORY_DIR = join(work, "mismatch-memory");
  await run("Reject incompatible engine in the extracted OpenCode adapter", [
    process.execPath,
    "reject-version.ts",
  ]);
  // Move the original output aside before rebuilding, preserving cache hardlinks.
  renameSync(join(installed, "dist"), join(work, "original-dist"));
  await run(
    "Rebuild incompatible Node entries",
    [process.execPath, "run", "prepack"],
    installed,
  );
  await run("Reject incompatible engine in Node", [
    "node",
    "node-consumer.mjs",
    "reject",
  ]);
  assert(!existsSync(env.OPENCODE_MEMORY_DIR));
} finally {
  assert.equal(dirname(realpathSync(work)), parent);
  assert.equal(realpathSync(work), work);
  rmSync(work, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}
