import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { executeImprovement } from "../src/improvement-domains.ts";
import { fitTextRoutes, predictTextRoutes, updateTextRoutes } from "../src/text-route.ts";
import { scoreTextRoutes } from "../src/text-route-score.ts";

const policy = { minObservations: 2, minAgreement: { numerator: 3, denominator: 4 } };
const sha = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
async function files(t: TestContext) {
  const w = await mkdtemp(join(tmpdir(), "ta-context-routing-"));
  t.after(() => rm(w, { recursive: true, force: true }));
  return { w, async batch(name: string, rows: object[]) {
    const path = join(w, name);
    await writeFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return path;
  } };
}

test("the opt-in router overrides the text vote only for a sufficiently supported unique context winner", async t => {
  const { w, batch } = await files(t);
  const training = await batch("train", [
    { id: "a", text: "parcel tracking north", context: "dispatch", queue: "post" },
    { id: "b", text: "parcel tracking east", context: "dispatch", queue: "post" },
    { id: "c", text: "invoice credit first", context: "single", queue: "billing" },
    { id: "d", text: "invoice credit second", context: "tie", queue: "billing" },
    { id: "e", text: "parcel transit third", context: "tie", queue: "post" },
    { id: "f", text: "invoice credit fourth", context: "split", queue: "billing" },
    { id: "g", text: "parcel mail fifth", context: "split", queue: "post" },
    { id: "h", text: "parcel tracking sixth", context: "split", queue: "post" },
    { id: "i", text: "still undecided", context: "unresolved", queue: null }
  ]);
  const model = await fitTextRoutes(w, training, policy);
  const names = ["dispatch", "single", "tie", "split", "other", "unresolved", undefined];
  const inputs = names.map((context, i) => ({ id: String(i), text: "invoice credit verification " + i, ...(context && { context }) }));
  const file = await batch("blind", inputs);
  const predicted = await predictTextRoutes(w, model.runDirectory, model.fitSha256, file);
  const forecast = JSON.parse(await readFile(join(predicted.runDirectory, "predictions.json"), "utf8")).rows;
  assert.deepEqual(forecast.map(r => r.baseline), Array(7).fill("billing"));
  assert.deepEqual(forecast.map(r => r.candidate), ["post", ...Array(6).fill("billing")]);
  const whyBytes = await readFile(join(predicted.runDirectory, "context-decisions.json"));
  const why = JSON.parse(whyBytes.toString());
  assert.equal(why.predictionsSha256, predicted.predictionsSha256);
  assert.equal(sha(whyBytes), predicted.contextDecisionsSha256);
  assert.deepEqual(why.rows.map(row => [row.reason, row.observations, row.leadingVotes]), [
    ["context-majority", 2, 2], ["insufficient-observations", 1, 1], ["tied", 2, 1],
    ["insufficient-agreement", 3, 2], ["unseen-context", 0, 0], ["unseen-context", 0, 0], ["missing-context", 0, 0],
  ]);
  for (const arm of ["candidate", "baseline"]) {
    const artifact = JSON.parse(await readFile(join(model.runDirectory, arm + ".json"), "utf8"));
    for (const i of [0, 1, 6]) {
      const { id, ...input } = inputs[i];
      assert.deepEqual(await executeImprovement("coding", artifact, input), { queue: forecast[i][arm] });
    }
    for (const invalid of [{ text: "", context: "dispatch" }, { text: "ok", context: "dispatch", queue: "post" },
      { text: "ok", context: null }, { text: "ok", context: "dispatch", topic: 2 }]) {
      await assert.rejects(executeImprovement("coding", artifact, invalid));
    }
  }
});

test("a blind update carries thresholds and uses only reviewed context labels", async t => {
  const { w, batch } = await files(t);
  const train = await batch("train", [
    { id: "a", text: "invoice credit bill", queue: "billing", context: "desk" },
    { id: "b", text: "parcel shipping address", queue: "post" },
  ]);
  const parent = await fitTextRoutes(w, train, policy);
  const inputs = await batch("tickets", [1, 2, 3, 4, 5].map(i => ({ id: String(i), text: "invoice bill sample " + i, context: "desk" })));
  const forecast = await predictTextRoutes(w, parent.runDirectory, parent.fitSha256, inputs);
  const refs = await batch("refs", [{ id: "1", queue: "post" }, { id: "2", queue: "post" }, { id: "3", queue: "post" }, { id: "4", queue: null }]);
  const refsHash = sha(await readFile(refs));
  const refit = () => updateTextRoutes(w, parent.runDirectory, parent.fitSha256, forecast.runDirectory, forecast.predictionsSha256, refs, refsHash);
  const child = await refit();
  assert.deepEqual(child.report.contextPolicy, policy);
  assert.equal(child.report.rows, 6);
  assert.equal(child.report.unresolved, 1);
  const newer = await batch("new", [{ id: "sixth", text: "invoice appeal transaction", context: "desk" }]);
  const out = await predictTextRoutes(w, child.runDirectory, child.fitSha256, newer);
  const why = JSON.parse(await readFile(join(out.runDirectory, "context-decisions.json"), "utf8")).rows[0];
  assert.deepEqual(why, { id: "sixth", reason: "context-majority", observations: 4, leadingVotes: 3 });
  const truth = await batch("answer", [{ id: "sixth", queue: "post" }]);
  assert.equal((await scoreTextRoutes(join(out.runDirectory, "predictions.json"), out.predictionsSha256, truth)).candidate.correct, 1);
  const older = await predictTextRoutes(w, parent.runDirectory, parent.fitSha256, newer);
  const oldWhy = JSON.parse(await readFile(join(older.runDirectory, "context-decisions.json"), "utf8")).rows[0];
  assert.equal(oldWhy.reason, "insufficient-observations");
  assert.equal((await refit()).fitSha256, child.fitSha256);
  await assert.rejects(predictTextRoutes(w, child.runDirectory, child.fitSha256, await batch("repeat", [
    { id: "5", text: "new content", context: "changed" }
  ])), /previously seen/i);
  await writeFile(join(forecast.runDirectory, "context-decisions.json"), "{}");
  await assert.rejects(refit(), /decision/i);
});

test("legacy artifact and fit digests survive; only opt-in data accepts a context", async t => {
  const { w, batch } = await files(t);
  const path = await batch("train", [{ id: "a", text: "refund invoice", queue: "billing" }, { id: "b", text: "broken cable", queue: "network" }]);
  const original = await fitTextRoutes(w, path);
  assert.equal(original.fitSha256, "b0c8c8892158ff682bf74f87dcc111f7112c280a9de12f00144ebf730f620110");
  assert.equal(original.report.candidateSha256, "1adf2275664d219db533677f68eea7792e5b04833e21dd0eeb4d641212147b0e");
  assert.equal(original.report.baselineSha256, "aad899cab4047746922aaa7adb2217dd6c76d31345110373326d2a164f608128");
  await assert.rejects(fitTextRoutes(w, await batch("legacy", [{ id: "seed", text: "hello", context: "desk", queue: "dept" }])));
  await assert.rejects(predictTextRoutes(w, original.runDirectory, original.fitSha256, await batch("legacy-ticket", [{ id: "in", text: "hello", context: "desk" }])));
  for (const invalid of [null, {}, { ...policy, extra: 1 }, { ...policy, minObservations: 8193 },
    { ...policy, minAgreement: { numerator: 2, denominator: 1 } }, { ...policy, minAgreement: { numerator: 0, denominator: 2 } }]) {
    await assert.rejects(fitTextRoutes(w, path, invalid as typeof policy), /context/i);
  }
  const model = await fitTextRoutes(w, path, policy);
  for (const context of [null, "   ", 42, ["wrong"], { nesting: true }, "é".repeat(129)]) {
    await assert.rejects(predictTextRoutes(w, model.runDirectory, model.fitSha256, await batch("invalid", [{ id: "x", text: "ok", context }])));
  }
  await assert.rejects(predictTextRoutes(w, model.runDirectory, model.fitSha256, await batch("leak", [{ id: "x", text: "ok", context: "desk", queue: "dept" }])));
});
