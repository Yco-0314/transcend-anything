import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../scripts/check-public-release.mjs", import.meta.url));

test("the installed-package verifier parses before the release bundle is built", () => {
  const verifier = fileURLToPath(new URL("../scripts/verify-package.mjs", import.meta.url));
  execFileSync(process.execPath, ["--check", verifier]);
});

test("public release requires the package version tag on a reviewed commit", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "ta-public-release-test-"));
  t.after(async () => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git",
    ["-c", "user.name=Release test", "-c", "user.email=release-test@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "tag.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  git("init", "-b", "main", "--quiet");
  await writeFile(join(cwd, "package.json"), '{"version":"1.2.3"}');
  git("add", "package.json");
  git("commit", "--quiet", "-m", "Reviewed release");
  const release = git("rev-parse", "HEAD");
  git("tag", "-am", "Version 1.2.3", "v1.2.3");
  git("tag", "v1.2.4");
  git("commit", "--allow-empty", "--quiet", "-m", "Next reviewed commit");
  const main = git("rev-parse", "HEAD");
  const check = (tag: string, commit: string, defaultRef = main) =>
    spawnSync(process.execPath, [checker, tag, commit, defaultRef], { cwd, encoding: "utf8" });

  const approved = check("v1.2.3", release);
  assert.equal(approved.status, 0, approved.stderr);
  assert.deepEqual(JSON.parse(approved.stdout), { tag: "v1.2.3", commit: release, defaultCommit: main });

  const wrongVersion = check("v1.2.4", release);
  assert.equal(wrongVersion.status, 1);
  assert.match(wrongVersion.stderr, /tag.*package version/i);
  const movedTag = check("v1.2.3", main);
  assert.equal(movedTag.status, 1);
  assert.match(movedTag.stderr, /tag.*candidate commit/i);
  const missingReview = check("v1.2.3", release, "--all");
  assert.equal(missingReview.status, 1);
  assert.match(missingReview.stderr, /full Git commit/i);

  git("checkout", "--quiet", "-b", "unreviewed", release);
  await writeFile(join(cwd, "package.json"), '{"version":"1.2.5"}');
  git("commit", "-am", "Unreviewed release", "--quiet");
  git("tag", "v1.2.5");
  const unreviewed = check("v1.2.5", git("rev-parse", "HEAD"));
  assert.equal(unreviewed.status, 1);
  assert.match(unreviewed.stderr, /reviewed default branch/i);
});
