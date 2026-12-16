import { execFileSync } from "node:child_process";
import pkg from "../package.json" with { type: "json" };
import { waitForPublished } from "./fanout-publish.mjs";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

async function verifyRelease() {
  const start = process.env.GITHUB_SHA;
  if (!start) throw new Error("GITHUB_SHA is required");

  // A new bump advances HEAD. Fan-out already waits for that publication.
  if (git("rev-parse", "HEAD") !== start) return;

  // Rerunning a failed job checks out its original SHA, which can predate
  // the bump and tag that reached main before npm failed.
  git("fetch", "--quiet", "--tags", "origin", "main");
  const tag = git(
    "tag",
    "--merged",
    "FETCH_HEAD",
    "--sort=-version:refname",
    "--list",
    "v*",
  )
    .split("\n")
    .find((name) => /^v\d+\.\d+\.\d+$/.test(name));
  if (!tag) return;

  const version = tag.slice(1);
  try {
    await waitForPublished(pkg.name, version);
  } catch {
    console.error(
      `::error::Could not confirm ${pkg.name}@${version} on npm. ` +
        `The remote tag ${tag} can make semantic-release skip a retry. ` +
        `Check the original Release log and run npm view ${pkg.name}@${version} version. ` +
        "If the registry is healthy and the version is missing, resolve the publish failure " +
        "and merge a releasable commit on main to publish a newer version. " +
        "Leave the tag in place and verify npm and adapter fan-out.",
    );
    process.exitCode = 1;
  }
}

await verifyRelease();
