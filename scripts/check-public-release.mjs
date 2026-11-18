import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";

const commitId = /^[a-f0-9]{40}$/u;
const releaseTag = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const git = (args) => execFileSync("git", ["--no-replace-objects", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();

try {
  const [tag, commit, defaultCommit, ...extra] = process.argv.slice(2);
  assert.equal(extra.length, 0, "Pass the release tag, candidate commit, and default branch commit.");
  assert.match(tag ?? "", releaseTag, "Pass a release version tag such as v1.2.3.");
  assert.match(commit ?? "", commitId, "Pass the full Git commit for the release candidate.");
  assert.match(defaultCommit ?? "", commitId, "Pass the full Git commit for the default branch.");
  assert.equal(git(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]), commit,
    "The release tag points to a different candidate commit.");
  const { version } = JSON.parse(git(["show", `${commit}:package.json`]));
  assert.equal(tag, `v${version}`, "The release tag does not match the package version.");
  const ancestry = spawnSync("git", ["--no-replace-objects", "merge-base", "--is-ancestor", commit, defaultCommit],
    { encoding: "utf8", timeout: 30_000 });
  if (ancestry.error) throw ancestry.error;
  assert.equal(ancestry.status, 0, "The release candidate must be reachable from the reviewed default branch.");
  console.log(JSON.stringify({ tag, commit, defaultCommit }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
