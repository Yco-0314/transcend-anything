import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyReviewQuery } from "../scripts/verify-review-query.mjs";

test("a review query leads to a qualified candidate and preserves the evidence consumed during selection", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-query-"));
  t.after(() => rm(workspace, {recursive:true,force:true}));
  execFileSync("git", ["init", "-q", workspace]);
  await verifyReviewQuery(workspace, (args: string[], code = 0, nodeArgs: string[] = []) => {
    const run = spawnSync(process.execPath, [...nodeArgs, "src/cli.ts", "--workspace", workspace, ...args], { encoding: "utf8" });
    assert.equal(run.status, code, run.stderr || run.stdout);
    return code === 2 ? run.stderr : JSON.parse(run.stdout);
  });
});
