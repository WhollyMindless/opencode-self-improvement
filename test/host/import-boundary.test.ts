import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parse } from "@babel/parser";

const ROOT = resolve(import.meta.dir, "../..");
const SRC = join(ROOT, "src");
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
  const tree = parse(source, {
    sourceType: "unambiguous",
    plugins: ["typescript", "jsx"],
    createImportExpressions: true,
  });
  function check(node: any) {
    if (node?.type !== "StringLiteral") return;
    const specifier: string = node.value;
    if (!specifier.startsWith(".")) return;
    const target = relative(ROOT, resolve(dirname(file), specifier)).replaceAll(
      "\\",
      "/",
    );
    // Entry forwarders are another route into an adapter, not a core API.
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
  ])
    expect(violations(file, source), source).toHaveLength(1);
  expect(
    violations(file, 'import type { MemoryHost } from "../host/runtime.ts";'),
  ).toEqual([]);
  expect(
    violations(file, 'const example = "../adapters/opencode/identity.ts";'),
  ).toEqual([]);
});
