import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectionMethod, learnCollectionSearch, validateCollectionSearch } from "../src/collection-search-history.ts";
import { correctImprovementFeedback } from "../src/improvement-governance.ts";
import { exportImprovement, importImprovement, initializeImprovement, observeImprovement, proposeGeneratedImprovement,
  runImprovement } from "../src/improvement.ts";

test("a repackaged module gets one vote across objects, including after import and relabelling", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-window-history-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fresh = join(workspace, "imported");
  for (const directory of [workspace, fresh]) execFileSync("git", ["init", "-q", directory]);
  const spec = { domain: "coding", artifact: { entrypoint: "pick", source: "export const pick = x => x.items.slice(0,1);" },
    cases: [{ id: "seed", input: { items: [1, 2] }, expected: [1, 2] }] };
  const runIds: string[] = [], digests: string[] = [];
  const sha = "a".repeat(64);
  for (const [id, file] of [["raw", sha], ["packed", "b".repeat(64)], ["other", "c".repeat(64)]]) {
    await initializeImprovement(workspace, id, spec);
    const input = { source: "artifact", evidence: { capability: "inspect-linux-module", artifactSha256: file,
      observation: { moduleImage: { sha256: id === "other" ? file : sha } } }, items: ["first", "second", "last"] };
    const run = await runImprovement(workspace, id, input);
    await observeImprovement(workspace, id, run.id, { source: "review", expected: input.items,
      baseline: { accepted: false, protectedPass: true } });
    const trial = await proposeGeneratedImprovement(workspace, id, 3);
    assert.ok("search" in trial && trial.search?.collection);
    digests.push(trial.search.collection.feedbackSha256);
    runIds.push(run.id);
  }
  assert.equal(new Set(digests).size, 3, "each exact input keeps a separate receipt");
  const raw = await learnCollectionSearch(workspace, ["raw"], []);
  assert.deepEqual(raw.ranking.map(({ successes, attempts }) => [successes, attempts]), [[1, 1], [0, 1], [0, 1]]);
  assert.deepEqual((await learnCollectionSearch(workspace, ["packed", "raw"], [])).ranking, raw.ranking);
  assert.deepEqual((await learnCollectionSearch(workspace, ["raw", "packed", "other"], [])).ranking
    .map(({ attempts }) => attempts), [2, 2, 2]);
  await initializeImprovement(workspace, "negative", spec);
  const missed = await runImprovement(workspace, "negative", { items: ["left", "right"] });
  await observeImprovement(workspace, "negative", missed.id, { source: "review", expected: ["right", "left"],
    baseline: { accepted: false, protectedPass: true } });
  const failed = await proposeGeneratedImprovement(workspace, "negative", 3);
  assert.equal(failed.status, "no-candidate");
  const negatives = await learnCollectionSearch(workspace, ["negative"], []);
  assert.deepEqual(negatives.ranking.map(({ successes, attempts }) => [successes, attempts]), [[0, 1], [0, 1], [0, 1]]);
  await correctImprovementFeedback(workspace, "negative", missed.id, { source: "revised-review", expected: ["left", "right"],
    baseline: { accepted: false, protectedPass: true } });
  const relabelled = await learnCollectionSearch(workspace, ["negative"], []);
  assert.equal(relabelled.excludedSearches, 1);
  assert.deepEqual(relabelled.ranking.map(({ attempts }) => attempts), [0, 0, 0]);
  const pinned = "raw@" + raw.sources[0].snapshot;
  await correctImprovementFeedback(workspace, "raw", runIds[0], { source: "corrected-review", expected: ["first"],
    baseline: { accepted: true, protectedPass: true } });
  const updated = await learnCollectionSearch(workspace, ["raw"], []);
  assert.equal(updated.excludedSearches, 1);
  assert.deepEqual(updated.ranking.map(({ attempts }) => attempts), [0, 0, 0]);
  assert.deepEqual((await learnCollectionSearch(workspace, [pinned], [])).ranking, raw.ranking);
  const bundle = await exportImprovement(workspace, "raw", join(workspace, "raw.bundle"));
  await importImprovement(fresh, "raw", bundle.path, bundle.sha256);
  assert.deepEqual(await learnCollectionSearch(fresh, ["raw"], []), updated);
  assert.deepEqual(await learnCollectionSearch(fresh, [pinned], []), raw);
});

test("tagged searches validate their attempt budget, training sources and archived failure lineage", () => {
  const digest = "a".repeat(64);
  const attempt = { artifactSha256: digest, casesPassed: 1, valid: true, elapsedMs: 0 };
  const receipt = { method: collectionMethod, budget: 1, attempts: [attempt],
    collection: { edits: ["all-items"], caseCount: 1, feedbackSha256: digest } };
  const failed = { ...receipt, attempts: [{ ...attempt, casesPassed: 0 }], id: "search", parent: "seed", developmentRuns: ["run"], status: "no-candidate" };
  assert.doesNotThrow(() => validateCollectionSearch(receipt));
  assert.doesNotThrow(() => validateCollectionSearch(failed, true));
  assert.doesNotThrow(() => validateCollectionSearch({ method: "older-method" }, true));
  for (const invalid of [
    { ...receipt, budget: 0 }, { ...receipt, collection: undefined },
    { ...receipt, attempts: [{ ...attempt, elapsedMs: -1 }] },
    { ...receipt, budget: 2, attempts: [attempt, attempt], collection: { ...receipt.collection, edits: ["all-items", "one-more-item"] } },
    { ...receipt, collection: { ...receipt.collection, training: { sources: Array(2).fill({ objectId: "same", snapshot: digest }),
      ranking: ["all-items", "one-more-item", "one-fewer-item"].map((kind) => ({ kind, successes: 0, attempts: 0 })), excludedSearches: 0 } } },
  ]) assert.throws(() => validateCollectionSearch(invalid), /collection search/i);
  assert.throws(() => validateCollectionSearch({ method: collectionMethod }), /collection search/i);
  assert.throws(() => validateCollectionSearch(receipt, true), /collection search/i);
  assert.throws(() => validateCollectionSearch({ ...failed, developmentRuns: ["run", "run"] }, true), /collection search/i);
});
