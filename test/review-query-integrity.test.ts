import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { initializeImprovement, observeImprovement, runImprovement } from "../src/improvement.ts";
import { proposeImprovementQuery, replayImprovementQuery, reviewImprovementQuery, runImprovementQuery } from "../src/improvement-review-query.ts";

test("review receipts bind sample bytes and reject leaked inputs, ambiguous manifests, and stale development feedback", async t => {
  const ws = await mkdtemp(join(tmpdir(), "ta-query-integrity-"));
  t.after(() => rm(ws, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", ws]);
  const object = "routing";
  const parent = { defaultQueue: "general", rules: [] };
  const candidate = { defaultQueue: "general", rules: [{ when: { topic: "bill" }, then: { queue: "billing" } }] };
  const fixed = { topic: "help", text: "fixed" };
  await initializeImprovement(ws, object, { domain: "workflow", artifact: parent,
    cases: [{ id: "seed", input: fixed, expected: { queue: "general" } }] });
  const manifest = { schemaVersion: 1, candidates: [{ id: "bills", artifact: candidate }],
    pool: [{ id: "interesting", input: { topic: "bill" }, cost: 1 }], maxExecutions: 4 };
  const file = join(ws, "input.json");
  await writeFile(file, JSON.stringify({ ...manifest, pool: [{ id: "copy", input: { ...fixed, text: "copy" }, cost: 1 }] }));
  await assert.rejects(runImprovementQuery(ws, object, file), /cohort|independen|overlap/i);
  await writeFile(file, JSON.stringify(manifest).replace('"schemaVersion":1', '"schemaVersion":2,"schemaVersion":1'));
  await assert.rejects(runImprovementQuery(ws, object, file), /duplicate/i);
  await writeFile(file, JSON.stringify(manifest));
  const query = await runImprovementQuery(ws, object, file);
  const samplePath = join(query.runDirectory, "sample.json");
  const sample = await readFile(samplePath);
  await writeFile(samplePath, "null");
  await assert.rejects(replayImprovementQuery(ws, object, query.runDirectory, query.receiptSha256), /digest|sample/i);
  await writeFile(samplePath, sample);
  const args = [ws, object, query.runDirectory, query.receiptSha256] as const;
  await writeFile(file, JSON.stringify({ schemaVersion: 1, sampleId: "wrong", expected: null }));
  await assert.rejects(reviewImprovementQuery(...args, file), /sample/i);
  const selected = await runImprovement(ws, object, manifest.pool[0].input);
  await observeImprovement(ws, object, selected.id, { source: "review", expected: { queue: "billing" },
    baseline: { accepted: false, protectedPass: true } });
  const changed = await runImprovement(ws, object, { topic: "changed" });
  await observeImprovement(ws, object, changed.id, { source: "review", expected: null, baseline: { accepted: true, protectedPass: true } });
  await assert.rejects(proposeImprovementQuery(...args, selected.id), /stale|changed/i);
});

test("parallel proposals consume one reviewed sample once and distinct assessments have distinct receipts", async t => {
  const ws = await mkdtemp(join(tmpdir(), "ta-query-retry-"));
  t.after(() => rm(ws, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", ws]);
  const object = "routes";
  const artifact = { defaultQueue: "general", rules: [] };
  const bill = { defaultQueue: "general", rules: [{ when: { topic: "bill" }, then: { queue: "billing" } }] };
  await initializeImprovement(ws, object, { domain: "workflow", artifact,
    cases: [{ id: "qualification", input: { topic: "bill", priority: "high" }, expected: { queue: "billing" } }] });
  const manifest = { schemaVersion: 1, candidates: [{ id: "billing-rule", artifact: bill }],
    pool: [{ id: "sample", input: { topic: "bill", priority: "low" }, cost: 1 }], maxExecutions: 2 };
  const path = join(ws, "input.json");
  await writeFile(path, JSON.stringify(manifest));
  const query = await runImprovementQuery(ws, object, path);
  const bound = [ws, object, query.runDirectory, query.receiptSha256] as const;
  const label = (queue: string) => ({ schemaVersion: 1, sampleId: "sample", expected: { queue } });
  await writeFile(path, JSON.stringify(label("other")));
  const external = await reviewImprovementQuery(...bound, path);
  await writeFile(path, JSON.stringify(label("billing")));
  const one = await reviewImprovementQuery(...bound, path);
  assert.equal(one.querySha256, query.receiptSha256);
  assert.equal(one.status, "one-consistent");
  assert.equal(external.status, "none-consistent");
  assert.notEqual(one.receiptSha256, external.receiptSha256);
  assert.equal((await reviewImprovementQuery(...bound, path)).receiptSha256, one.receiptSha256);
  const run = await runImprovement(ws, object, manifest.pool[0].input);
  await assert.rejects(proposeImprovementQuery(...bound, run.id), /mature/i);
  await observeImprovement(ws, object, run.id, { source: "review", expected: label("billing").expected,
    baseline: { accepted: false, protectedPass: true } });
  const results = await Promise.all(Array.from({ length: 4 }, () => proposeImprovementQuery(...bound, run.id)));
  assert.equal(new Set(results.map(result => result.id)).size, 1);
  assert.equal(results[0].status, "ready");
});

test("quality review rejects copied cohorts even when unrelated input fields change", async t => {
  const ws = await mkdtemp(join(tmpdir(), "ta-query-quality-"));
  t.after(() => rm(ws, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", ws]);
  const policy = (field: string) => ({ schemaVersion: 1, checks: [{ id: field, field, kind: "required" }] });
  const object = "verify";
  await initializeImprovement(ws, object, { domain: "data-quality", artifact: policy("alpha"),
    cases: [{ id: "frozen", input: { alpha: "a", beta: 3, notes: "original" }, expected: { valid: true, failures: [] } }] });
  const file = join(ws, "input.json");
  await writeFile(file, JSON.stringify({ schemaVersion: 1, candidates: [{ id: "beta", artifact: policy("beta") }], maxExecutions: 2,
    pool: [{ id: "copy", input: { alpha: "a", beta: 3, notes: "modified" }, cost: 1 }] }));
  await assert.rejects(runImprovementQuery(ws, object, file), /cohort|independen|overlap/i);
});

test("an identity declared only by a candidate still prevents reuse of a historical linkage source", async t => {
  const ws = await mkdtemp(join(tmpdir(), "ta-query-alias-"));
  t.after(() => rm(ws, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", ws]);
  const parent = { schemaVersion: 1, detailId: "identity", keys: [{ record: "id", detail: "identity" }],
    enabledKeys: [], fields: [{ record: "medium", detail: "material" }] };
  const candidate = { ...parent, keys: [...parent.keys, { record: "alias", detail: "otherKey" }], enabledKeys: ["alias"] };
  const record = (id: number, alias: string) => ({ record: { id, alias, medium: null }, details: [] });
  const object = "linkage";
  await initializeImprovement(ws, object, { domain: "record-linkage", artifact: parent,
    cases: [{ id: "frozen", input: record(10, "first"), expected: {} }] });
  await runImprovement(ws, object, record(20, "from-history"));
  const file = join(ws, "input.json");
  await writeFile(file, JSON.stringify({ schemaVersion: 1, candidates: [{ id: "aliases", artifact: candidate }], maxExecutions: 2,
    pool: [{ id: "copy", cost: 1, input: { record: { id: 30 }, details: [{ identity: 40, otherKey: "from-history" }] } }] }));
  await assert.rejects(runImprovementQuery(ws, object, file), /cohort|independen|overlap/i);
});
