import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse } from "@babel/parser";

const ROOT = resolve(import.meta.dir, "../..");
const SRC = join(ROOT, "src");
const publicEngine = new Set([
  "opencode-self-improvement/host",
  "opencode-self-improvement/status",
]);
const forwarders = new Set(["src/index.ts", "index.ts", "tui.ts"]);
// Former translator paths stay forbidden if shared code recreates the old route.
const legacyAdapters = new Set([
  "src/core/host.ts",
  "src/events.ts",
  "src/capture/runtime.ts",
  "src/capture/transcript.ts",
  "src/identity/host-events.ts",
  "src/init/ensure.ts",
  "src/inject/host-delivery.ts",
]);
function isAdapter(target: string): boolean {
  return (
    target.startsWith("src/adapters/") ||
    target === "src/adapters" ||
    target.startsWith("src/tui/") ||
    legacyAdapters.has(target) ||
    legacyAdapters.has(`${target}.ts`)
  );
}

function violations(file: string, source: string): string[] {
  const found: string[] = [];
  const owner = relative(ROOT, file)
    .replaceAll("\\", "/")
    .match(/^src\/adapters\/([^/]+)\//)?.[1];
  const tree = parse(source, {
    sourceType: "unambiguous",
    plugins: ["typescript", "jsx"],
    createImportExpressions: true,
  });
  function check(node: any) {
    if (!node) return;
    const specifier: string | undefined =
      node?.type === "StringLiteral"
        ? node.value
        : node?.type === "TemplateLiteral" && node.expressions.length === 0
          ? node.quasis[0].value.cooked
          : undefined;
    const reject = () =>
      found.push(
        `${relative(ROOT, file)}:${node?.loc?.start.line}: unsupported dependency ${specifier ?? "(computed)"}`,
      );
    if (specifier === undefined) {
      if (owner) reject();
      return;
    }
    if (
      specifier === "opencode-self-improvement" ||
      specifier.startsWith("opencode-self-improvement/")
    ) {
      if (!publicEngine.has(specifier)) reject();
      return;
    }
    if (
      owner &&
      (specifier.startsWith("#") ||
        specifier.startsWith("file:") ||
        isAbsolute(specifier))
    ) {
      reject();
      return;
    }
    if (!specifier.startsWith(".")) return;
    const target = relative(ROOT, resolve(dirname(file), specifier)).replaceAll(
      "\\",
      "/",
    );
    // Entry forwarders are another route into an adapter, not a core API.
    if (owner && target.startsWith(`src/adapters/${owner}/`)) return;
    if (owner) {
      reject();
      return;
    }
    if (
      isAdapter(target) ||
      forwarders.has(target) ||
      forwarders.has(`${target}.ts`)
    ) {
      found.push(
        `${relative(ROOT, file)}:${node.loc.start.line}: core imports ${specifier}`,
      );
    }
  }
  function visit(node: any) {
    if (!node || typeof node !== "object") return;
    if (
      [
        "ImportDeclaration",
        "ExportNamedDeclaration",
        "ExportAllDeclaration",
        "ImportExpression",
      ].includes(node.type)
    )
      check(node.source);
    else if (node.type === "TSExternalModuleReference") check(node.expression);
    else if (node.type === "TSImportType") check(node.argument);
    else if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "require"
    )
      check(node.arguments[0]);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === "object") visit(child);
    }
  }
  visit(tree);
  return found;
}

test("shared source cannot depend on adapters or their entry forwarders", () => {
  const files = [
    ...new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}").scanSync({
      cwd: SRC,
    }),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.startsWith("adapters/") && file !== "index.ts");
  expect(files).toContain("runtime/setup.ts");
  expect(files.length).toBeGreaterThan(100);
  expect(
    files.flatMap((file) => {
      const path = join(SRC, file);
      return violations(path, readFileSync(path, "utf8"));
    }),
  ).toEqual([]);
});

test("each adapter owns its implementation without cross-adapter imports", () => {
  const files = [
    ...new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}").scanSync({
      cwd: join(SRC, "adapters"),
    }),
  ].map((file) => file.replaceAll("\\", "/"));
  expect(files).toContain("opencode/plugin.ts");
  for (const file of files) {
    expect(file.split("/").length).toBeGreaterThan(1);
    const path = join(SRC, "adapters", file);
    expect(violations(path, readFileSync(path, "utf8")), file).toEqual([]);
  }
  const file = join(SRC, "adapters/oh-my-pi/extension.ts");
  for (const source of [
    'import { textContent } from "../pi/delivery.ts";',
    'export * from "../pi-family/capture.ts";',
    'import type { PluginCtx } from "../opencode/context.ts";',
    'const lazy = import("../pi/runtime.ts");',
    'import "../../../index.ts";',
  ])
    expect(violations(file, source), source).toHaveLength(1);
  expect(violations(file, 'import "./capture.ts";')).toEqual([]);
  expect(violations(file, 'import "../../host/runtime.ts";')).toHaveLength(1);
  expect(violations(file, 'import "opencode-self-improvement/host";')).toEqual(
    [],
  );
  expect(
    violations(file, 'import "opencode-self-improvement/status";'),
  ).toEqual([]);
});

test("adapters cannot bypass the public engine API with types, aliases or lazy loads", () => {
  const file = join(SRC, "adapters/pi/runtime.ts");
  for (const source of [
    'import "../../runtime/setup.ts";',
    'import type { MemoryHost } from "../../host/runtime.ts";',
    'export { memoryRoot } from "../../core/config/paths.ts";',
    'const helpers = require("../../telemetry/record.ts");',
    'type Private = typeof import("../../host/runtime.ts");',
    'import "opencode-self-improvement/src/runtime/setup.ts";',
    'import "opencode-self-improvement/pi";',
    'import "opencode-self-improvement/oh-my-pi";',
    'import "opencode-self-improvement/tui";',
    'import "opencode-self-improvement";',
    'import "#engine";',
    "const helper = import(`../../host/runtime.ts`);",
    "const helper = import(variable);",
    "const helper = require(variable);",
  ])
    expect(violations(file, source), source).toHaveLength(1);
});

test("boundary inspection covers values, types, re-exports and lazy dependencies", () => {
  const file = join(SRC, "runtime/setup.ts");
  for (const source of [
    'import { toolIdentity } from "../adapters/opencode/identity.ts";',
    'import type { Context } from "../adapters/pi/context.ts";',
    'export * from "../adapters/oh-my-pi/context.ts";',
    'export { toolIdentity } from "../adapters/opencode/identity.ts";',
    'const module = import("../adapters/opencode/identity.ts");',
    'const module = require("../adapters/opencode/identity.ts");',
    'import module = require("../adapters/opencode/identity.ts");',
    'type Module = typeof import("../adapters/opencode/identity.ts");',
    'import "../runtime/../adapters/opencode/identity.ts";',
    'import "../index.ts";',
    'import "../../index";',
    'import "../../tui.ts";',
    ...[...legacyAdapters, "src/tui/panel.tsx"].map(
      (target) => `import "../${target.slice(4)}";`,
    ),
    'import { createOpenCodeHost } from "../core/host";',
    'import "opencode-self-improvement/pi";',
    'import "opencode-self-improvement/oh-my-pi";',
    'import "opencode-self-improvement/tui";',
    'import "opencode-self-improvement";',
  ])
    expect(violations(file, source), source).toHaveLength(1);
  expect(
    violations(file, 'import type { MemoryHost } from "../host/runtime.ts";'),
  ).toEqual([]);
  expect(
    violations(file, 'const example = "../adapters/opencode/identity.ts";'),
  ).toEqual([]);
});
