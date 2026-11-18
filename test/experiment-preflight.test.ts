import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { initializeImprovement, replayImprovement } from "../src/improvement.ts";
import { runScreenedImprovement } from "../src/screened-input.ts";
import { verifyExperiment } from "../src/experiment-preflight.ts";

const packetPath = new URL("../fixtures/preflight/routing.json", import.meta.url);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("preflight binds the frozen protocol, catches a weak control and rejects reused holdouts", async () => {
  const bytes = await readFile(packetPath);
  const report = await verifyExperiment(bytes, digest(bytes));
  assert.equal(report.status, "ready");
  assert.equal(report.sameVersion.disagreements, 0);
  assert.ok(report.weakControl.regressions > 0);
  assert.deepEqual(report.sameVersion.firstArmCounts, [2, 2]);
  assert.ok(report.abstention.every(({ passed }) => passed));
  const reused = JSON.parse(bytes.toString());
  reused.rounds[1].holdout[0].input = reused.rounds[0].holdout[0].input;
  const changed = Buffer.from(JSON.stringify(reused));
  await assert.rejects(verifyExperiment(changed, digest(bytes)), /frozen protocol/i);
  await assert.rejects(verifyExperiment(changed, digest(changed)), /cohort/i);
  const earlierDevelopment = JSON.parse(bytes.toString());
  earlierDevelopment.rounds[1].holdout[0].input = earlierDevelopment.rounds[0].development[0].input;
  earlierDevelopment.rounds[0].development[0].provenance = { artifactSha256: "a".repeat(64) };
  earlierDevelopment.rounds[1].holdout[0].provenance = { artifactSha256: "b".repeat(64) };
  const leaked = Buffer.from(JSON.stringify(earlierDevelopment));
  await assert.rejects(verifyExperiment(leaked, digest(leaked)), /cohort/i);
});

test("screening excludes sensitive synthetic strings from Git objects, exported bundle and replay", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-screening-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", workspace]);
  await initializeImprovement(workspace, "routing", {
    domain: "workflow", artifact: { defaultQueue: "general", rules: [{ when: { hasOrderId: true }, then: { queue: "orders" } }] },
    cases: [{ id: "seed", input: { topic: "other" }, expected: { queue: "general" } }],
  });
  const secret = "synthetic-secret-" + randomUUID();
  const inputPath = join(workspace, "incoming.json");
  await writeFile(inputPath, JSON.stringify({ topic: "order", orderId: secret, note: secret }));
  const profile = { version: 1, fields: {
    topic: { kind: "enum", values: ["order", "other"] },
    orderId: { kind: "presence", source: "orderId", marker: "provided" },
  } };
  const receipt = await runScreenedImprovement(workspace, "routing", profile, inputPath, secret);
  const retry = await runScreenedImprovement(workspace, "routing", profile, inputPath, secret);
  assert.deepEqual(retry, receipt);
  assert.deepEqual(receipt.input, { topic: "order", orderId: "provided" });
  assert.deepEqual(receipt.baseline.output, { queue: "orders" });
  assert.equal(JSON.stringify(receipt).includes(secret), false);
  assert.equal((await replayImprovement(workspace, "routing", receipt.id)).reproduced, true);
  await writeFile(inputPath, JSON.stringify({ topic: secret }));
  await assert.rejects(runScreenedImprovement(workspace, "routing", profile, inputPath), (error: Error) =>
    /screened/i.test(error.message) && !error.message.includes(secret));
  await rm(inputPath);
  const list = execFileSync("git", ["-C", workspace, "cat-file", "--batch-all-objects", "--batch"], { encoding: "utf8" });
  assert.equal(list.includes(secret), false);
  const { exportImprovementWorkspaceStore, importImprovementWorkspaceStore } = await import("../src/improvement-workspace-store.ts");
  const { validateRestoredWorkspace } = await import("../src/improvement-governance.ts");
  const { mkdir } = await import("node:fs/promises");
  const bundle = join(workspace, "state.bundle");
  const archived = await exportImprovementWorkspaceStore(workspace, bundle, validateRestoredWorkspace);
  const destination = join(workspace, "restored");
  await mkdir(destination);
  execFileSync("git", ["init", "-q", destination]);
  await importImprovementWorkspaceStore(destination, bundle, archived.sha256, validateRestoredWorkspace);
  const restored = execFileSync("git", ["-C", destination, "cat-file", "--batch-all-objects", "--batch"], { encoding: "utf8" });
  assert.equal(restored.includes(secret), false);
  assert.equal((await replayImprovement(destination, "routing", receipt.id)).reproduced, true);
});

test("release screening derives digest agreement and true markers from the raw receipt fields", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-release-screening-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", workspace]);
  await initializeImprovement(workspace, "release-intake", {
    domain: "workflow", artifact: { defaultQueue: "request-evidence", rules: [
      { when: { topic: "conflict" }, then: { queue: "reconcile" } },
      { when: { topic: "agree", hasOrderId: true }, then: { queue: "maintainer-review" } },
    ] },
    cases: [{ id: "unconfirmed", input: {}, expected: { queue: "request-evidence" }, protected: true }],
  });
  const inputPath = join(workspace, "incoming.json");
  const profile = { version: 1, fields: {
    topic: { kind: "sha256-agreement", sources: ["packageDigest", "installedDigest", "rebuiltDigest"] },
    orderId: { kind: "all-true", sources: ["replayMatched", "originalAbsent"], marker: "replay-confirmed" },
  } };
  const a = "ab".repeat(32);
  const b = "c7".repeat(32);
  const verified = { packageDigest: a, installedDigest: a.toUpperCase(), rebuiltDigest: a, replayMatched: true, originalAbsent: true };
  const outcomes = [
    { raw: verified, input: { topic: "agree", orderId: "replay-confirmed" }, queue: "maintainer-review" },
    { raw: { ...verified, originalAbsent: false }, input: { topic: "agree" }, queue: "request-evidence" },
    { raw: { ...verified, originalAbsent: "true" }, input: { topic: "agree" }, queue: "request-evidence" },
    { raw: { packageDigest: a, installedDigest: b }, input: { topic: "conflict" }, queue: "reconcile" },
    { raw: { packageDigest: a, installedDigest: a }, input: { topic: "missing" }, queue: "request-evidence" },
    { raw: { packageDigest: a, installedDigest: null }, input: { topic: "invalid" }, queue: "request-evidence" },
  ];
  for (const { raw, input, queue } of outcomes) {
    await writeFile(inputPath, JSON.stringify(raw));
    const receipt = await runScreenedImprovement(workspace, "release-intake", profile, inputPath);
    assert.deepEqual(receipt.input, input);
    assert.deepEqual(receipt.baseline.output, { queue });
    assert.equal((await replayImprovement(workspace, "release-intake", receipt.id)).reproduced, true);
  }
  const history = execFileSync("git", ["-C", workspace, "cat-file", "--batch-all-objects", "--batch"], { encoding: "utf8" });
  for (const original of [a, b, a.toUpperCase()]) assert.equal(history.includes(original), false);
});

test("workflow preflight rejects a relabeled development ticket as a new holdout", async () => {
  const packet = JSON.parse(await readFile(packetPath, "utf8"));
  const development = packet.rounds[0].development[0];
  packet.rounds[1].holdout[0].input = { ...development.input, evidenceId: "claimed-independent" };
  const bytes = Buffer.from(JSON.stringify(packet));
  await assert.rejects(verifyExperiment(bytes, digest(bytes)), /cohort/i);
});
