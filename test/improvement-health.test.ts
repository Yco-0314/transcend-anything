import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { initializeImprovement, runImprovement } from "../src/improvement.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const spec = {
  domain: "workflow",
  artifact: { defaultQueue: "general", rules: [] },
  cases: [{ id: "anchor", input: { topic: "anchor" }, expected: { queue: "general" }, protected: true }],
};

test("health reports a bounded production run window without copying inputs or diagnostics", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-health-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", workspace]);
  await initializeImprovement(workspace, "routing", { ...spec, profile: "production", gate: { minPairs: 1, minAgeMs: 0 } });
  await initializeImprovement(workspace, "explore", spec);
  const packet = join(workspace, "limits.json");
  const call = (object: string) => spawnSync(process.execPath,
    [cli, "--workspace", workspace, "improvement-health", object, packet], { encoding: "utf8" });
  const write = (runLimit: number, failed: number) => writeFile(packet, JSON.stringify({
    schemaVersion: 1, windowRuns: runLimit, minRuns: 2, maxFailedRuns: failed, maxExecutionP95Ms: 2000,
  }));
  await write(2, 0);
  const empty = call("routing");
  assert.equal(empty.status, 1, empty.stderr);
  assert.equal(JSON.parse(empty.stdout).status, "blocked");
  await runImprovement(workspace, "routing", { topic: "probe-private-marker" });
  const failure = await runImprovement(workspace, "routing", { topic: true, debug: "probe-private-marker" });
  assert.equal(failure.baseline.status, "failed");
  const blocked = call("routing");
  assert.equal(blocked.status, 1, blocked.stderr);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.runs.observed, 2);
  assert.equal(report.runs.failed, 1);
  assert.equal(report.runs.withCandidate, 0);
  assert.deepEqual(report.reasons, ["failed-run-budget"]);
  assert.doesNotMatch(blocked.stdout + blocked.stderr, /probe-private-marker|Workflow ticket/);
  await write(2, 1);
  const ready = call("routing");
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(JSON.parse(ready.stdout).status, "ready");
  assert.equal(call("explore").status, 1);
  await write(0, 0);
  const invalid = call("routing");
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, "");
});
