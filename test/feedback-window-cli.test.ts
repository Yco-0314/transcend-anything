import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyFeedbackWindow } from "../scripts/verify-feedback-window.mjs";

test("the operator can propose a feedback-guided window, qualify it, and restore the previous cap", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-feedback-window-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", workspace]);
  await verifyFeedbackWindow(workspace, (args: string[], code = 0) => {
    const run = spawnSync(process.execPath, ["src/cli.ts", "--workspace", workspace, ...args], { encoding: "utf8" });
    assert.equal(run.status, code, run.stderr || run.stdout);
    return JSON.parse(run.stdout);
  });
});
