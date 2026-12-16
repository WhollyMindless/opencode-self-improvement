// Release policy for this repository. Owner decision, 2026-12-15.
//
// Every merge to main produces a release. The only exempt commit types are
// `docs` and `ci`: neither changes what the published package does. Every
// other type bumps patch, including a type this repository has never used.
// `feat` stays minor and a `BREAKING CHANGE` footer stays major.
//
// The reason is mislabelling, not semantics. A commit type records how the
// author described the change; it does not say what the diff does to behavior
// a model can see. Functional work lands labelled `refactor` and `test` on a
// normal week, and this file used to carry nothing but the analyzer's built-in
// table, which has no row for either type. Those merges produced no version,
// and the version is the only signal downstream: the bump commit, the tag, the
// npm publish, the GitHub release and the fan-out to ocsi-dsh, ocsi-pi and
// ocsi-oh-my-pi all key off it, so a real change never reached the engine
// event bus because a label said it was not a change.
//
// So the exemption is written as an exclusion list, narrow on purpose, and
// anything unrecognized fails toward releasing.
//
// Two mechanics of @semantic-release/commit-analyzer shaped the rule table,
// and both are load-bearing:
//   - Every rule that matches a commit is evaluated and the highest release
//     kept, so the feature row and the broad row coexist in any order and a
//     feature still comes out minor.
//   - A matching rule that returns `false` is a verdict as far as the analyzer
//     is concerned: the built-in table is skipped for that commit, and a `false`
//     row replaces any real type evaluated before it. A row of the form "docs
//     does not bump" placed after any other matching rule therefore demotes
//     that commit to no release, a `docs` commit carrying a breaking footer
//     included. The exempt types are kept out of the broad row's pattern
//     instead, so no rule returns false and no future reordering can quietly
//     eat a release.
//
// Rule globs are case-sensitive, so the exempt and feature rows spell out the
// case forms the built-in table carried. A header that does not parse as a
// conventional commit at all — `Merge pull request #751 from …` — has no type
// for any rule to match; such a merge is released by the typed commits it
// brings into the range.
//
// test/release/release-policy.test.ts runs these rules through the analyzer
// semantic-release itself calls, and fails when the mapping drifts.
export default {
  branches: ["main"],
  tagFormat: "v${version}",
  plugins: [
    [
      "@semantic-release/commit-analyzer",
      {
        releaseRules: [
          // A breaking footer outranks every type below it, exempt types
          // included: no label exempts a breaking change.
          { breaking: true, release: "major" },
          // Undoing shipped work changes shipped behavior.
          { revert: true, release: "patch" },
          // Features stay minor, in the cases the built-in table knew.
          { type: "{feat,FEAT}", release: "minor" },
          // The policy in one line: everything that is not documentation or
          // continuous integration bumps patch. `fix` and `perf` arrive here,
          // and so does any type this repository has not used yet.
          { type: "!(docs|Docs|DOCS|ci|Ci|CI)", release: "patch" },
        ],
      },
    ],
    "@semantic-release/release-notes-generator",
    "@semantic-release/npm",
    // Order matters: npm publishes before the bump commit and the GitHub
    // release exist, so a failed publish leaves no tag behind.
    ["@semantic-release/git", { assets: ["package.json"] }],
    "@semantic-release/github",
  ],
};
