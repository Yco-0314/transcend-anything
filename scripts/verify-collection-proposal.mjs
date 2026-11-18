import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Exercise the public installed CLI against separate source and target correction records. */
export async function verifyCollectionProposal(directory, call) {
  const artifact = { entrypoint: "pick", source: "export const pick = rows => rows.slice(0, 1);" };
  const save = async (name, value) => {
    const path = join(directory, name + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  const sourceInput = ["one", "two", "three"];
  for (const [object, input] of [["window-source", sourceInput], ["window-target", [11, 12, 13]], ["window-overlap", [21, 22, 23]]]) {
    const cases = [
      { id: "empty", input: [], expected: [], protected: true },
      { id: "two-selected", input: ["a", "b", "c", "d"], expected: ["a", "b"] },
    ];
    if (object === "window-overlap") cases.push({ id: "reserved", input: sourceInput, expected: sourceInput.slice(0, 2) });
    call(["improvement-init", object, await save(object + "-spec", { domain: "coding", artifact, cases })]);
    const run = call(["improvement-run", object, await save(object + "-input", input)]);
    assert.deepEqual(run.baseline.output, input.slice(0, 1));
    const outcome = { source: "installed-package-verifier", baseline: { accepted: false, protectedPass: true }, expected: input.slice(0, 2) };
    call(["improvement-feedback", object, run.id, await save(object + "-feedback", outcome)]);
  }
  const trained = call(["improvement-propose", "window-source", "--budget", "3"]);
  assert.equal(trained.status, "ready");
  const noHistory = call(["improvement-propose", "window-target", "--budget", "1"], 1);
  assert.equal(noHistory.status, "no-candidate");
  assert.deepEqual(noHistory.collection.edits, ["all-items"]);
  const learned = call(["improvement-propose", "window-target", "--budget", "1", "--learn-from", "window-source"]);
  assert.equal(learned.status, "ready");
  assert.deepEqual(learned.search.collection.edits, ["one-more-item"]);
  const training = learned.search.collection.training;
  assert.deepEqual(training.ranking.map(({ successes, attempts }) => [successes, attempts]), [[1, 1], [0, 1], [0, 1]]);
  const pinned = "window-source@" + training.sources[0].snapshot;
  const overlap = call(["improvement-propose", "window-overlap", "--budget", "1", "--learn-from", pinned], 1);
  assert.equal(overlap.status, "no-candidate");
  assert.equal(overlap.collection.training.excludedSearches, 1);
  assert.ok(overlap.collection.training.ranking.every(({ attempts }) => attempts === 0));
  const fresh = await save("window-shadow", [41, 42, 43, 44, 45]);
  const shadow = call(["improvement-run", "window-target", fresh, learned.id]);
  assert.deepEqual(shadow.baseline.output, [41]);
  assert.deepEqual(shadow.candidate.output, [41, 42]);
  return { method: learned.search.method, trainingAttempts: trained.search.attempts.length, targetAttempts: learned.search.attempts.length,
    keptProtectedCase: true, excludedOverlappingSearches: overlap.collection.training.excludedSearches };
}
