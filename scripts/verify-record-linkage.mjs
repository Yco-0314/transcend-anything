import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Qualify two successive policies through the installed public CLI using independent synthetic records. */
export async function verifyRecordLinkage(directory, call) {
  assert.deepEqual(call(["improvement-domain", "record-linkage"]), { schemaVersion: 1, permissions: [] });
  const object = "inventory-links";
  const artifact = { schemaVersion: 1, detailId: "sourceId",
    keys: [{ record: "serial", detail: "serialNo" }, { record: "catalogKey", detail: "lookup" }],
    enabledKeys: [], fields: [{ record: "component", detail: "part" }] };
  function sample(tag, key, completed = false) {
    const detail = { sourceId: "source-" + tag, serialNo: "sn-" + tag, lookup: "sku-" + tag, part: "part-" + tag };
    const record = { [key]: key === "serial" ? detail.serialNo : detail.lookup, component: completed ? "already checked" : null, note: tag };
    const input = { record, details: [detail] };
    const expected = completed ? { decision: "unchanged", matched: null, record, provenance: {} }
      : { decision: "enrich", matched: detail.sourceId, record: { ...record, component: detail.part },
        provenance: { component: { detailId: detail.sourceId, field: "part" } } };
    return { input, expected };
  }
  let serial = 0;
  async function save(value) {
    const path = join(directory, "linkage-" + ++serial + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  }
  const cases = [
    { id: "leave-populated", protected: true, ...sample("kept", "serial", true) },
    { id: "indexed-by-serial", ...sample("suite-one", "serial") },
    { id: "indexed-by-catalog", ...sample("suite-two", "catalogKey") },
  ];
  const seed = call(["improvement-init", object, await save({ domain: "record-linkage", artifact, cases,
    profile: "production", gate: { minPairs: 2, minAgeMs: 0 } })]).release;
  const policy = await save({ schemaVersion: 1, minRuns: 2, maxFailedRuns: 0, maxElapsedP95Ms: 30_000, maxAgeMs: 300_000 });
  const releases = [];
  const observed = { accepted: false, protectedPass: true };
  for (const key of ["serial", "catalogKey"]) {
    const dev = sample(key + "-review", key);
    const run = call(["improvement-run", object, await save(dev.input)]);
    assert.deepEqual(run.baseline.output, { decision: "review", matched: null, record: dev.input.record, provenance: {} });
    call(["improvement-feedback", object, run.id, await save({ source: "inventory-verifier", baseline: observed, expected: dev.expected })]);
    const trial = call(["improvement-propose", object, "--budget", "1"]);
    assert.equal(trial.status, "ready");
    assert.equal(trial.search.method, "corrected-record-linkage-keys-v1");
    assert.deepEqual(trial.search.linkage, { reviewedOutputs: 1, keyProbes: 1, consistencyChecks: 1 });
    assert.deepEqual(trial.artifact.enabledKeys, key === "serial" ? ["serial"] : ["serial", "catalogKey"]);
    const stage = call(["improvement-stage", object, trial.id, policy]);
    for (const suffix of ["a", "b"]) {
      const unit = sample(key + "-shadow-" + suffix, key);
      const pair = call(["improvement-shadow", object, stage.rolloutId, key + "-" + suffix, await save(unit.input)]).run;
      assert.equal(pair.baseline.output.decision, "review");
      assert.deepEqual(pair.candidate.output, unit.expected);
      call(["improvement-feedback", object, pair.id, await save({ source: "inventory-verifier",
        baseline: observed, candidate: { accepted: true, protectedPass: true }, expected: unit.expected })]);
    }
    const release = call(["improvement-promote", object, trial.id]).release;
    assert.match(release.qualificationSha256, /^[a-f0-9]{64}$/);
    releases.push(release);
  }
  const fresh = sample("new-catalog-record", "catalogKey");
  const path = await save(fresh.input);
  const receipt = call(["improvement-run", object, path]);
  assert.deepEqual(receipt.baseline.output, fresh.expected);
  assert.equal(call(["improvement-replay", object, receipt.id]).reproduced, true);
  assert.equal(call(["improvement-rollback", object]).release.id, releases[0].id);
  assert.equal(call(["improvement-run", object, path]).baseline.output.decision, "review");
  assert.equal(call(["improvement-restore", object, releases[1].id]).release.id, releases[1].id);
  return { initialKeys: seed.artifact.enabledKeys, approvedKeys: releases.map(r => r.artifact.enabledKeys),
    qualificationDigests: releases.map(r => r.qualificationSha256), replayed: true, rolledBack: true };
}
