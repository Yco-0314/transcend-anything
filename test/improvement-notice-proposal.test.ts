import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { correctImprovementFeedback } from "../src/improvement-governance.ts";
import { proposeWorkflowNotices } from "../src/improvement-notice-proposal.ts";
import { readImprovementStore } from "../src/improvement-store.ts";
import { initializeImprovement, nextImprovement, observeImprovement, promoteImprovement, requalifyImprovement,
  runImprovement } from "../src/improvement.ts";
import { compileWorkflowNotices } from "../src/workflow-notices.ts";

const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const base = { defaultQueue: "local", rules: [{ when: { priority: "critical" }, then: { queue: "maintainers" } }] };
const updated = { queue: "toolchain" };
const topic = "arm64-wheel";

async function setup(t: TestContext, protectedTopic: string) {
  const workspace = await mkdtemp(join(tmpdir(), "ta-notice-ledger-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", workspace]);
  const content = "Direct arm64-wheel builds to the toolchain queue.";
  const changes = JSON.stringify([{ id: "build-change", when: { topic }, then: updated,
    byteOffset: 0, sizeBytes: Buffer.byteLength(content), quoteSha256: sha(content) }]);
  const at = "2025-05-01T00:00:00Z";
  const manifest = JSON.stringify({ schemaVersion: 1, base, matchFields: ["topic"], sources: [{
    id: "build", file: "notice.txt", sha256: sha(content), changesFile: "changes.json", changesSha256: sha(changes),
    url: "https://example.org/build-notice", availableAt: at,
  }] });
  const path = join(workspace, "manifest.json");
  await Promise.all([writeFile(path, manifest), writeFile(join(workspace, "notice.txt"), content),
    writeFile(join(workspace, "changes.json"), changes)]);
  const { runDirectory, receiptSha256 } = await compileWorkflowNotices(workspace, path, sha(manifest), at);
  const spec = { domain: "workflow", artifact: base, cases: [
    { id: "target", input: { topic }, expected: updated },
    { id: "protected", input: { topic: protectedTopic, priority: "critical" }, expected: { queue: "maintainers" }, protected: true },
  ] };
  await initializeImprovement(workspace, "builds", spec);
  const propose = (objectId = "builds") => proposeWorkflowNotices(workspace, objectId, runDirectory, receiptSha256);
  return { workspace, spec, propose, runDirectory, receiptSha256 };
}

async function feedback(workspace: string) {
  const development = await runImprovement(workspace, "builds", { topic, priority: "normal" });
  await observeImprovement(workspace, "builds", development.id, {
    source: "independent-review", baseline: { accepted: false, protectedPass: true }, expected: updated,
  });
  return development.id;
}

test("a verified notice proposes against current corrected development feedback and preserves withdrawal on correction", async (t) => {
  const { workspace, propose, receiptSha256 } = await setup(t, "billing");
  const seed = (await nextImprovement(workspace, "builds")).release;
  const cold = await propose();
  assert.equal(cold.status, "no-candidate");
  assert.ok("attempts" in cold);
  assert.equal(cold.method, "workflow-notices@1/" + receiptSha256);
  assert.deepEqual(cold.attempts, []);
  const development = await feedback(workspace);
  const trial = await propose();
  assert.equal(trial.status, "ready");
  assert.ok("decision" in trial);
  assert.equal(trial.search?.method, "workflow-notices@1/" + receiptSha256);
  assert.deepEqual(trial.developmentRuns, [development]);
  assert.deepEqual(trial.decision.gained, ["target"]);
  assert.equal((await nextImprovement(workspace, "builds")).release.id, seed.id);
  const retry = await propose();
  assert.deepEqual(retry.developmentRuns, [development]);
  await promoteImprovement(workspace, "builds", trial.id);
  const active = (await nextImprovement(workspace, "builds")).release.id;
  assert.notEqual(active, seed.id);
  assert.equal((await requalifyImprovement(workspace, "builds", active)).release.id, active);
  await correctImprovementFeedback(workspace, "builds", development, {
    source: "revised-review", baseline: { accepted: true, protectedPass: true }, expected: { queue: "local" },
  });
  assert.equal((await nextImprovement(workspace, "builds")).release.id, seed.id);
  await assert.rejects(promoteImprovement(workspace, "builds", retry.id));
});

test("a notice can still lose a protected case, and a stale base or digest cannot write a trial", async (t) => {
  const { workspace, spec, propose, runDirectory } = await setup(t, topic);
  await initializeImprovement(workspace, "other", { ...spec, artifact: { ...base, defaultQueue: "other" } });
  const old = await readImprovementStore(workspace, "other");
  await assert.rejects(propose("other"), /base.*active/i);
  assert.equal((await readImprovementStore(workspace, "other"))?.id, old?.id);
  await feedback(workspace);
  const before = await readImprovementStore(workspace, "builds");
  await assert.rejects(proposeWorkflowNotices(workspace, "builds", runDirectory, "0".repeat(64)));
  assert.equal((await readImprovementStore(workspace, "builds"))?.id, before?.id);
  const trial = await propose();
  assert.equal(trial.status, "blocked");
  assert.ok("decision" in trial);
  assert.deepEqual(trial.decision.failedProtected, ["protected"]);
  await assert.rejects(promoteImprovement(workspace, "builds", trial.id));
});
