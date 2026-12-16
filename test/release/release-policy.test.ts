// Release policy guard: which commit titles produce a version.
//
// semantic-release owns this decision and nothing else in this repo reads it.
// Its verdict alone gates the package version, the tag, the npm publish, the
// GitHub release and — one step downstream — the fan-out to the adapter repos,
// whose gate compares versions rather than asking whether a release happened.
// The release workflow is the only caller and it runs only on main, so a
// mapping that drifts here would drift silently in production.
//
// The policy being pinned: every merge to main produces a release. Only
// documentation and continuous-integration commits are exempt, because they
// ship nothing. Everything else bumps patch, and a commit type this repo has
// never used bumps patch too. The reason is mislabelling: `refactor` and
// `test` describe how an author chose to write a change, not whether the diff
// alters behavior a model can see, and a label must not be able to hide a
// change from the bus. `feat` stays minor and a `BREAKING CHANGE` footer stays
// major.
//
// Both halves are the real thing: the config is resolved with the same loader
// and search order semantic-release uses, and each case runs through the same
// commit-analyzer it calls. No copy of either lives here.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cosmiconfig } from "cosmiconfig";

const REPO = resolve(import.meta.dir, "..", "..");
const ANALYZER = "@semantic-release/commit-analyzer";

type Release = string | false | null;
type Rule = {
  type?: string;
  breaking?: boolean;
  revert?: boolean;
  release: Release;
};
type PluginEntry = string | [string, Record<string, unknown>?];
type ReleaseConfig = {
  branches?: unknown;
  tagFormat?: unknown;
  plugins?: PluginEntry[];
};
type Commit = { message: string; hash: string };
type Analyzer = (
  pluginConfig: { releaseRules?: Rule[] },
  context: {
    commits: Commit[];
    logger: { log: (...args: unknown[]) => void };
    cwd: string;
  },
) => Promise<Release>;

/**
 * The release config exactly as `npx semantic-release` resolves it: the same
 * cosmiconfig search, so a file that outranks the intended one fails here
 * instead of surprising the release job.
 */
async function loadedReleaseConfig(): Promise<{
  filepath: string;
  config: ReleaseConfig;
}> {
  const found = await cosmiconfig("release").search(REPO);
  if (!found) throw new Error(`no release config resolves from ${REPO}`);
  return { filepath: found.filepath, config: found.config as ReleaseConfig };
}

/** The commit-analyzer options inside that config, or `{}` for a bare entry. */
function analyzerOptions(config: ReleaseConfig): { releaseRules?: Rule[] } {
  const entry = (config.plugins ?? []).find(
    (p) => (Array.isArray(p) ? p[0] : p) === ANALYZER,
  );
  if (!entry)
    throw new Error("the release config does not run the commit analyzer");
  return (Array.isArray(entry) ? (entry[1] ?? {}) : {}) as {
    releaseRules?: Rule[];
  };
}

/**
 * Ask the analyzer what release a commit message earns. Several messages ask
 * what a merge range earns, which is how the analyzer actually decides.
 */
async function releaseFor(...messages: string[]): Promise<Release> {
  // A variable specifier keeps the analyzer's missing types out of the
  // project's typecheck rather than needing a shim for a dependency.
  const { analyzeCommits } = (await import(ANALYZER)) as {
    analyzeCommits: Analyzer;
  };
  const { config } = await loadedReleaseConfig();
  const commits = messages.map((message, n) => ({
    message,
    hash: n.toString(16).padStart(40, "0"),
  }));
  return analyzeCommits(analyzerOptions(config), {
    commits,
    logger: { log: () => {} },
    cwd: REPO,
  });
}

test("the annotated config is the one the release job loads", async () => {
  const { filepath } = await loadedReleaseConfig();
  // Strict JSON carries no comment, so the policy lives in the JavaScript
  // config. The loader reaches `.releaserc.json` first: leave one behind and
  // the annotated file stops being the policy with nothing to show for it.
  expect(filepath.endsWith("release.config.js")).toBe(true);
  // The loader reaches `package.json` before either, and a `release` key there
  // would outrank the annotated config the same way.
  const pkg = JSON.parse(
    readFileSync(resolve(REPO, "package.json"), "utf8"),
  ) as { release?: unknown };
  expect(pkg.release).toBeUndefined();
});

test("the exemption list is the only thing that does not bump", async () => {
  const { config } = await loadedReleaseConfig();
  const rules = analyzerOptions(config).releaseRules ?? [];
  // A rule that matches and returns `false` is a verdict, so the built-in
  // table never runs for that commit, and a `false` row replaces any real type
  // evaluated before it: one `false` row after a rule that also matches
  // demotes the commit to no release, including a breaking commit. Exempt
  // types stay out of the broad rule's pattern so every rule's value is a
  // real release type.
  expect(rules.filter((rule) => rule.release === false)).toEqual([]);
});

test("a refactor merge produces a patch release", async () => {
  // The title shape that shipped unreleased: a squashed refactor merge,
  // carrying its pull-request reference, that changed what the model is shown.
  expect(
    await releaseFor(
      "refactor(recall): one shared model-facing selection path so no channel leaks a withheld row (#757)",
    ),
  ).toBe("patch");
});

test("a test merge produces a patch release", async () => {
  expect(
    await releaseFor(
      "test(recall): pin the selection path against a withheld row",
    ),
  ).toBe("patch");
});

test("a docs merge and a ci merge produce no release", async () => {
  expect(await releaseFor("docs(reference): describe the selection path")).toBe(
    null,
  );
  expect(await releaseFor("ci: pin the release runner image")).toBe(null);
});

test("a range holding only docs and ci produces no release", async () => {
  // The title's "docs-only" is per range, not per commit: a docs merge that
  // lands behind unreleased functional commits is not a docs-only range.
  expect(
    await releaseFor(
      "docs(reference): expand the adapter guide",
      "ci: drop the unused matrix entry",
    ),
  ).toBe(null);
  expect(
    await releaseFor(
      "docs(reference): expand the adapter guide",
      "test(host): cover the version floor",
    ),
  ).toBe("patch");
});

test("every other commit type produces at least a patch release", async () => {
  const titles = [
    "fix(store): stop a blocked write from reporting success",
    "perf(recall): cache the packument lookup",
    "chore: refresh the lockfile",
    "build(esm): emit the host entry as esm",
    "style: reformat the resolver",
    "revert: drop the experimental reranker",
    // A type this repo has never used. The policy is an exemption list, so an
    // unfamiliar type bumps rather than disappearing the way `refactor` did.
    "deps: bump the parser",
  ];
  for (const title of titles) expect(await releaseFor(title)).toBe("patch");
});

test("a feature stays minor and a breaking change stays major", async () => {
  expect(await releaseFor("feat(recall): add a recall channel")).toBe("minor");
  const breaking = "BREAKING CHANGE: the selection path changes shape";
  expect(
    await releaseFor(
      `refactor(api): drop the legacy selection path\n\n${breaking}`,
    ),
  ).toBe("major");
  // The exemption must not swallow a major: a docs commit carrying the footer
  // is still a breaking change.
  expect(
    await releaseFor(`docs(reference): describe the new shape\n\n${breaking}`),
  ).toBe("major");
});

test("the highest type in a range wins", async () => {
  expect(
    await releaseFor(
      "test(host): cover the version floor",
      "feat(recall): add a recall channel",
    ),
  ).toBe("minor");
  expect(
    await releaseFor(
      "feat(recall): add a recall channel",
      "refactor(store): tidy the writer",
    ),
  ).toBe("minor");
});

test("a revert of shipped work produces a patch release", async () => {
  const reverted = "1".repeat(40);
  expect(
    await releaseFor(
      `revert: "feat(recall): add a recall channel"\n\nThis reverts commit ${reverted}.`,
    ),
  ).toBe("patch");
});
