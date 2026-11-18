import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Predict cardinal categories in candidate order. Reserve count 0 for an independent audit.
const catalog = {
  schemaVersion: 1, family: "intl-cardinal-plural-rules", candidates: ["en", "fr", "ru", "ar"],
  probes: [
    { id: "count-2", cost: 1, outcomes: ["other", "other", "few", "two"] },
    { id: "count-3", cost: 1, outcomes: ["other", "other", "few", "few"] },
    { id: "count-1.5", cost: 1, outcomes: ["other", "one", "other", "other"] },
  ],
};
const counts = new Map([["count-2", 2], ["count-3", 3], ["count-1.5", 1.5]]);

export async function runProbeDemo(cli, workspace) {
  const target = new Intl.PluralRules("fr", { type: "cardinal" });
  const caseId = "unmarked-cardinal-formatter";
  const call = (...args) => JSON.parse(execFileSync(process.execPath, [cli, "--workspace", workspace, ...args],
    { encoding: "utf8", timeout: 30_000 }));
  async function save(name, payload) {
    const path = join(workspace, name + ".json");
    await writeFile(path, JSON.stringify(payload) + "\n");
    return path;
  }
  const catalogPath = await save("catalog", catalog);
  const policy = call("probe-policy", catalogPath);
  assert.equal(policy.report.status, "proven");
  const witness = call("probe-policy-check", "--from-run", policy.runDirectory, policy.receiptSha256);
  assert.equal(witness.report.worstCost, policy.report.worstCost);
  assert.deepEqual(call("probe-policy-check-replay", witness.runDirectory, witness.receiptSha256), witness);
  const guaranteedBudget = witness.report.worstCost;
  async function identify(check, id, formatter) {
    const task = await save("task", {schemaVersion:1, caseId:id, strategy:"checked", budget:check.report.worstCost});
    let plan = call("probe-plan-from-check", check.runDirectory, check.receiptSha256, task);
    const observations = [];
    while (plan.report.status === "probe") {
      const probe = plan.report.next.probe;
      const count = counts.get(probe);
      assert.ok(count !== undefined && observations.length < check.report.worstCost);
      const category = formatter.select(count);
      observations.push({count, category});
      const answer = await save("answer", {schemaVersion:1, planSha256:plan.receiptSha256, probe, outcome:category});
      plan = call("probe-observe", plan.runDirectory, plan.receiptSha256, answer);
    }
    assert.equal(plan.report.status, "identified");
    return {plan, observations};
  }
  const {plan, observations} = await identify(witness, caseId, target);
  const checks = await save("audit-checks", { schemaVersion: 1, planSha256: plan.receiptSha256,
    checks: [{ id: "count-0", cost: 1, outcomes: ["other", "one", "many", "zero"] }] });
  const category = target.select(0);
  const references = await save("audit-reference", { schemaVersion: 1, caseId,
    checksSha256: createHash("sha256").update(await readFile(checks)).digest("hex"), source: "Intl.PluralRules.select(0)",
    observations: [{ probe: "count-0", outcome: category }] });
  const audit = call("probe-audit", plan.runDirectory, plan.receiptSha256, checks, references);
  assert.equal(audit.report.status, "supported");

  // Read runtime metadata only after inference and the held-out behavioral check.
  const confirmedLocale = target.resolvedOptions().locale;
  const confirmation = await save("confirmation", { schemaVersion: 1, caseId, candidate: confirmedLocale,
    source: "Intl.PluralRules.resolvedOptions().locale, ICU " + process.versions.icu });
  const learned = call("probe-learn", audit.runDirectory, audit.receiptSha256, confirmation);
  assert.equal(learned.report.status, "learned");
  assert.deepEqual(call("probe-replay", learned.runDirectory, learned.receiptSha256), learned);
  // On the three catalog counts, Welsh agrees with Arabic. Count 11 separates them.
  const welsh = new Intl.PluralRules("cy");
  const wrong = (await identify(witness, "unlisted-formatter", welsh)).plan;
  assert.deepEqual(wrong.report.candidates, ["ar"]);
  counts.set("count-11", 11);
  const panel = [...catalog.probes, {id:"count-11", cost:1, outcomes:["other","other","many","many"]}];
  const checkPath = await save("new-checks", {schemaVersion:1, planSha256:wrong.receiptSha256, checks:panel});
  const observed = panel.map(p => ({probe:p.id, outcome:welsh.select(counts.get(p.id))}));
  const referencePath = await save("new-reference", {schemaVersion:1, caseId:wrong.report.caseId,
    checksSha256:createHash("sha256").update(await readFile(checkPath)).digest("hex"),
    source:"Node Intl.PluralRules, ICU " + process.versions.icu, observations:observed});
  const refuted = call("probe-audit",wrong.runDirectory,wrong.receiptSha256,checkPath,referencePath);
  assert.equal(refuted.report.status,"refuted");
  const newId = welsh.resolvedOptions().locale;
  assert.equal(newId, "cy", "This demo needs an ICU distribution with Welsh plural rules.");
  const expansion = call("probe-catalog-extend",refuted.runDirectory,refuted.receiptSha256,newId);
  assert.equal(expansion.report.status,"extended");
  assert.deepEqual(call("probe-catalog-extend-replay",expansion.runDirectory,expansion.receiptSha256),expansion);
  const fitted = call("probe-policy-fit",join(expansion.runDirectory,"expanded-catalog.json"));
  const fittedCheck = call("probe-policy-check","--from-run",fitted.runDirectory,fitted.receiptSha256);
  const future = [];
  for (const id of [...catalog.candidates, newId]) {
    const formatter = new Intl.PluralRules(id);
    const result = await identify(fittedCheck, "later-formatter-" + future.length, formatter);
    const expected = formatter.resolvedOptions().locale;
    assert.deepEqual(result.plan.report.candidates,[expected]);
    future.push({identified:expected, queries:result.observations.length});
  }
  return { workspace, guaranteedBudget, checkedCandidates: witness.report.candidateCosts.length,
    observations, identifiedLocale: plan.report.candidates[0], confirmedLocale,
    audit: { count: 0, category, status: audit.report.status }, historyCases: learned.report.cases,
    history: join(learned.runDirectory, "history.json"), receiptSha256: learned.receiptSha256, replayed: true,
    repair:{originalGuess:wrong.report.candidates[0], counterexample:refuted.report.firstMismatch,
      independentChecks:refuted.report.observed, added:newId, future, receiptSha256:expansion.receiptSha256} };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packed = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const cli = process.argv[2] ? resolve(process.argv[2]) : existsSync(packed) ? packed : fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const workspace = await mkdtemp(join(tmpdir(), "ta-probe-demo-"));
  console.log(JSON.stringify(await runProbeDemo(cli, workspace), null, 2));
}
