import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { optionKinds, checkOptions } from "../../src/runtime/options.ts";
import { loadPlugin } from "../harness.ts";
import { readEvidenceLog as evidence } from "../helpers/logfmt.ts";
import { withTempStore } from "../helpers/temp-store.ts";

const store = withTempStore({ prefix: "osi-options-" });

test("the startup registry matches the plugin option reference", () => {
  const doc = readFileSync(
    new URL("../../docs/reference/options.md", import.meta.url),
    "utf8",
  );
  const names = Array.from(
    doc
      .split("## Plugin options")[1]!
      .split("###")[0]!
      .matchAll(/^\| `(\w+)` \|/gm),
    (m) => m[1],
  );
  expect(Object.keys(optionKinds).sort()).toEqual(names.sort());
});

test("a misspelled switch wins in both orders without changing the input", () => {
  for (const config of [
    { autoCapture: true, autocapture: false },
    { autocapture: false, autoCapture: true },
  ]) {
    expect(checkOptions(config).options.autoCapture).toBe(false);
    expect(config.autoCapture).toBe(true);
  }
});

test.each(["autocapture", "autoCapture", "autoCaptur", "autoCaputre"])(
  "%s cannot silently enable capture",
  async (key) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const plugin = await loadPlugin(store.root, {
      [key]: key === "autoCapture" ? "false" : false,
    });
    try {
      expect(warn.mock.calls).toHaveLength(1);
      const warning = String(warn.mock.calls[0]![0]);
      expect(warning).toContain("autoCapture");
      if (key !== "autoCapture")
        expect(warning).toContain("Did you mean autoCapture?");
      expect(plugin.capture.events.subscribeCalls).toBe(1);
      expect(evidence().find((row) => row.ev === "plugin_load")?.capture).toBe(
        "off",
      );
      expect(
        evidence().filter((row) => row.ev === "option_ignored"),
      ).toHaveLength(1);
      expect(await plugin.tool.memory_status!.execute({})).toContain(key);
    } finally {
      warn.mockRestore();
      await plugin.cleanup();
    }
  },
);

test("valid numeric strings and partial tool lists preserve usable settings", () => {
  const parsed = checkOptions({
    captureEveryNTurns: "0",
    captureSeatLimit: "2",
    pullTools: ["read", false],
  });
  expect(parsed.options.captureEveryNTurns).toBe(0);
  expect(parsed.pullScope.tools).toEqual(["read"]);
  expect(parsed.warnings.map((w) => w.option)).toEqual(["pullTools"]);
});

test("a pinned model and disabled master switch do not hide ignored settings", async () => {
  const secret = "do-not-log-this-option-value";
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const plugin = await loadPlugin(store.root, {
      autoCapture: false,
      captureOnCompact: true,
      captureModel: "fake/model",
      captureOptions: { malformed: secret },
      generateOverrides: {
        options: { temperature: secret, reasoning_effort: "none" },
      },
    });
    try {
      const status = await plugin.tool.memory_status!.execute({});
      const rows = evidence().filter((row) => row.ev === "option_ignored");
      expect(rows.map((row) => row.option).sort()).toEqual([
        "captureOnCompact",
        "captureOptions",
        "generateOverrides",
      ]);
      expect(warn.mock.calls).toHaveLength(3);
      for (const row of rows) expect(status).toContain(String(row.message));
      expect(JSON.stringify([rows, warn.mock.calls, status])).not.toContain(
        secret,
      );
      expect(evidence().find((row) => row.ev === "plugin_load")?.capture).toBe(
        "switch_mismatch",
      );
    } finally {
      await plugin.cleanup();
    }
  } finally {
    warn.mockRestore();
  }
});

test("one startup owns its warnings even when another setup changes the workspace", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {
    setRepoScope({ key: "different", path: "elsewhere" });
  });
  try {
    const plugin = await loadPlugin(store.root, {
      otherSetting: "x",
      typoOption: 123,
    });
    try {
      const warnings = evidence().filter((row) => row.ev === "option_ignored");
      expect(warnings).toHaveLength(2);
      for (const row of warnings) expect(row.repoPath).toBe(store.root);
    } finally {
      await plugin.cleanup();
    }
  } finally {
    warn.mockRestore();
    setRepoScope(null);
  }
});

test("an unsupported provider restriction cannot silently narrow a global lock", () => {
  const { warnings } = checkOptions({
    generateOverrides: { providerID: "private", options: { temperature: 0 } },
  });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.message).toContain("globally");
  expect(warnings[0]!.message).not.toContain("private");
});

test("an existing negative injection cap stays disabled", () => {
  const result = checkOptions({ injectBudget: -1, frontierBudget: "-1" });
  expect(result.options).toEqual({ injectBudget: -1, frontierBudget: "-1" });
  expect(result.warnings).toEqual([]);
});

test("ignored options are reported once without values and don't survive a clean startup", async () => {
  const secret = "do-not-log-this-value";
  const bad = {
    injectBudget: secret,
    frontierBudget: secret,
    captureMax: Symbol("invalid number"),
    otherOption: secret,
    captureSeatLimit: -1,
    captureEveryNTurns: true,
    generateOverrides: {},
    captureOptions: { bad: secret },
    pullOutputChars: secret,
    pullTools: secret,
    notifyBlocked: 42,
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const plugin = await loadPlugin(store.root, bad);
    try {
      const status = await plugin.tool.memory_status!.execute({});
      const rows = evidence().filter((row) => row.ev === "option_ignored");
      const warnings = warn.mock.calls.map(([line]) => String(line));
      expect(rows).toHaveLength(Object.keys(bad).length);
      expect(warnings).toHaveLength(rows.length);
      for (const key of Object.keys(bad)) {
        expect(rows.filter((row) => row.option === key)).toHaveLength(1);
        expect(warnings.filter((line) => line.includes(key))).toHaveLength(1);
        expect(status).toContain(key);
      }
      expect(JSON.stringify([evidence(), warnings, status])).not.toContain(
        secret,
      );
    } finally {
      await plugin.cleanup();
    }
    warn.mockClear();
    for (const opts of [
      undefined,
      {
        autoCapture: false,
        captureSeatLimit: 0,
        captureEveryNTurns: 0,
        pullTools: [],
        pullOutputChars: 0,
        injectBudget: 4096,
      },
    ]) {
      const clean = await loadPlugin(store.root, opts);
      try {
        expect(await clean.tool.memory_status!.execute({})).not.toContain(
          "otherOption",
        );
        expect(warn.mock.calls).toHaveLength(0);
        expect(
          evidence().filter((row) => row.ev === "option_ignored"),
        ).toHaveLength(Object.keys(bad).length);
      } finally {
        await clean.cleanup();
      }
    }
  } finally {
    warn.mockRestore();
  }
});
