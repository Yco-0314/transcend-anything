import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as learner from "../src/learned-rule.ts";

const sha = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
const config = { schemaVersion: 1, baseline: "fixed", alternative: "candidate", features: ["length", "size"], costUnit: "calls",
  minSupport: 2, maxRegressions: 0 };
const cold = (id: string, v: number | null) => ({ id, cohortSha256: sha(id), features: { length: v, size: v } });
const assess = (passed: boolean | null, cost: number | null = null) => ({ passed, cost });
const row = (id: string, v: number | null, b: boolean | null, a: boolean | null) => ({
  ...cold(id, v), baseline: assess(b), alternative: assess(a),
});
async function local(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ta-learned-rule-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let n = 0;
  const file = async (data: string) => { const path = join(root, String(n++)); await writeFile(path, data); return path; };
  const batch = (rows: object[]) => file(rows.map(r => JSON.stringify(r) + "\n").join(""));
  const fit = async (rows: object[], spec = config) => learner.fitLearnedRule(root, await file(JSON.stringify(spec)), await batch(rows));
  return { root, file, batch, fit };
}

test("fit prefers conservative correctness gain and resolves feature and direction ties deterministically", async t => {
  const { fit } = await local(t);
  const rows = [row("a", 1, false, true), row("b", 2, false, true), row("c", 3, true, false), row("d", null, true, false)];
  const result = await fit(rows);
  assert.deepEqual(result.report.rule, { kind: "threshold", feature: "length", operator: "<=", cutoff: 2 });
  assert.deepEqual(result.report.evidence, { criterion: "correctness", switched: 2, knownPairs: 2, lowerNetCorrect: 2, worstRegressions: 0, costDelta: null });
  assert.equal(sha(await readFile(join(result.runDirectory, "fit.json"))), result.fitSha256);
  assert.deepEqual((await fit([row("p", 0, false, true), row("q", 0, false, true)])).report.rule,
    { kind: "threshold", feature: "length", operator: "<=", cutoff: 0 });
});

test("blind forecasts follow the frozen rule and refuse outcome fields, reused cohorts and archive drift", async t => {
  const { root, batch, fit } = await local(t);
  const model = await fit([row("a", 1, false, true), row("b", 5, false, true), row("c", 9, true, false)]);
  const predict = async (rows: object[]) => learner.predictLearnedRule(root, model.runDirectory, model.fitSha256, await batch(rows));
  const cases = [cold("future", 4), cold("later", 7), cold("missing", null)];
  const p = await predict(cases);
  const raw = await readFile(join(p.runDirectory, "predictions.json"));
  assert.equal(sha(raw), p.predictionsSha256);
  assert.deepEqual(JSON.parse(raw.toString()).rows.map(r => r.selected), ["candidate", "fixed", "fixed"]);
  assert.equal((await predict(cases)).predictionsSha256, p.predictionsSha256);
  for (const bad of [[{ ...cold("q", 0), alternative: assess(true) }], [cold("a", 0)], [{ ...cold("other", 2), cohortSha256: sha("a") }]]) {
    await assert.rejects(predict(bad));
  }
  await writeFile(join(model.runDirectory, "rule.json"), '{"kind":"baseline"}');
  await assert.rejects(predict(cases), /frozen|digest|differ/i);
});

test("only the registered reviews enter the next fit while every exposed case stays sealed", async t => {
  const { root, batch, fit, file } = await local(t);
  const initial = await fit([]);
  assert.deepEqual(initial.report.rule, { kind: "baseline" });
  const cases = [cold("m", 7), cold("a", 1), cold("x", null)];
  const pred = await learner.predictLearnedRule(root, initial.runDirectory, initial.fitSha256, await batch(cases));
  const raw = [cases[1], cases[0]].map(({ id }) => JSON.stringify({ id, baseline: assess(false, 4), alternative: assess(true, 3) })).join("\r\n");
  const rev = await file(raw);
  const update = (parent, path: string, digest: string) => learner.updateLearnedRule(root, parent.runDirectory, parent.fitSha256,
    pred.runDirectory, pred.predictionsSha256, path, digest);
  const child = await update(initial, rev, sha(raw));
  const updateReceipt = JSON.parse(await readFile(join(child.runDirectory, "update.json"), "utf8"));
  assert.equal(child.change.status, "changed");
  assert.deepEqual(child.change, updateReceipt.change);
  assert.equal(child.report.rows, 2);
  assert.equal(child.report.unreviewed, 1);
  assert.equal(child.report.evidence.lowerNetCorrect, 2);
  const history = (await readFile(join(child.runDirectory, "history.jsonl"), "utf8")).trimEnd().split("\n").map(r => JSON.parse(r).id);
  assert.deepEqual(history, ["m", "a"]);
  const lineage = JSON.parse(await readFile(join(child.runDirectory, "lineage.json"), "utf8"));
  assert.equal(lineage.parentFitSha256, initial.fitSha256);
  assert.equal(lineage.reviewsSha256, sha(raw));
  assert.equal(sha(await readFile(join(child.runDirectory, "update.json"))), child.updateSha256);
  assert.deepEqual(await readFile(join(child.runDirectory, "reviews.jsonl"), "utf8"), raw);
  assert.equal((await update(initial, rev, sha(raw))).fitSha256, child.fitSha256);
  await assert.rejects(update(child, rev, sha(raw)));
  for (const [id, origin] of [["x", "fresh"], ["alias1", "x"], ["m", "fresh"], ["alias2", "m"]]) {
    await assert.rejects(learner.predictLearnedRule(root, child.runDirectory, child.fitSha256, await batch([{ ...cold(id, 2), cohortSha256: sha(origin) }])), /reuses/i);
  }
  await assert.rejects(update(initial, rev, sha(raw + "x")), /digest/i);
  await writeFile(join(pred.runDirectory, "cases.jsonl"), JSON.stringify(cold("swapped", 0)) + "\n");
  await assert.rejects(update(initial, rev, sha(raw)), /frozen|replay/i);
});

test("evidence treats missing outcomes independently and compares measured costs exactly", async t => {
  const { fit } = await local(t), large = Number.MAX_SAFE_INTEGER;
  const costs = (baseCosts: number[], altCosts: (number | null)[]) => baseCosts.map((v,i) => ({
    ...cold("k"+i, 5), baseline: assess(true,v), alternative: assess(true,altCosts[i]),
  }));
  const cheaper = await fit(costs([large,large,1,0], [large,large,0,0]));
  assert.equal(cheaper.report.evidence.criterion, "cost");
  assert.equal(cheaper.report.evidence.costDelta, "-1");
  const savings = await fit(costs([large,large,large], [0,0,0]));
  assert.equal(savings.report.evidence.costDelta, (-3n * BigInt(large)).toString());
  for (const input of [costs([large,large], [large,large]), costs([large,large], [0,null]),
    [row("a",1,false,true), row("b",1,false,true), row("unknown",1,null,null)]]) {
    assert.deepEqual((await fit(input)).report.rule, { kind: "baseline" });
  }
  const permitted = await fit([row("a",1,false,true), row("b",1,false,true), row("unknown",1,null,null)], { ...config, maxRegressions: 1 });
  assert.equal(permitted.report.evidence.worstRegressions, 1);
  assert.equal(permitted.report.evidence.lowerNetCorrect, 1);
  assert.equal(permitted.report.evidence.knownPairs, 2);
  const lowSupport = await fit([row("a",1,false,true), row("b",1,false,null)]);
  assert.deepEqual(lowSupport.report.rule, { kind:"baseline" });
});

test("strict row schemas, units, duplicate members, feature count and unsafe integer tokens fail before writing", async t => {
  const { root, file, fit } = await local(t);
  const history = JSON.stringify(row("a",1,false,true));
  const spec = await file(JSON.stringify(config));
  const malformed = [
    history.replace('"length":1','"length":1,"l\\u0065ngth":2'),
    history.replace('"length":1','"length":9007199254740990.5'),
    history.replace('"length":1','"length":9007199254740992'),
    history.replace('"cost":null','"cost":-1'),history.replace('"baseline":','"baselineExtra":'),
    history+'\n'+history, JSON.stringify({...row("other",1,false,true),cohortSha256:"A".repeat(64)}),
  ];
  for (const text of malformed) await assert.rejects(learner.fitLearnedRule(root,spec,await file(text)));
  for (const bad of [{...config,features:Array.from({length:33},(_,i)=>String(i))}, {...config,features:["a","a"]},
    {...config,baseline:config.alternative},{...config,minSupport:0},{...config,maxRegressions:-1}]) {
    await assert.rejects(fit([],bad));
  }
  await assert.rejects(readdir(join(root,"runs")), /ENOENT/u);
});

test("ordered scans agree with direct enumeration of all splits and completions on mixed evidence", async t => {
  const { fit } = await local(t);
  let state = 59;
  function pick<T>(values: T[]) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(state / 4294967296 * values.length)];
  }
  const verdicts = [null, true, false], values = [null, -3, 0, 2, 4], costs = [null, 0, 2, 7, 12];
  const options = (v: boolean | null) => v === null ? [0, 1] : [Number(v)];
  for (let trial = 0; trial < 45; trial++) {
    const spec = { ...config, minSupport: pick([1,2,3]), maxRegressions: pick([0,1,2,3]) };
    const cases = Array.from({ length: 13 }, (_, i) => ({ ...cold("case" + i, null), features: { length: pick(values), size: pick(values) },
      baseline: assess(pick(verdicts), pick(costs)), alternative: assess(pick(verdicts), pick(costs)) }));
    const eligible = [];
    for (const feature of spec.features) {
      const cutoffs = [...new Set(cases.map(r => r.features[feature]).filter(n => n !== null))].sort((a,b) => a-b);
      for (const operator of ["<=", ">="]) for (const cutoff of cutoffs) {
        const selected = cases.filter(r => r.features[feature] !== null && (operator === "<=" ? r.features[feature] <= cutoff : r.features[feature] >= cutoff));
        const outcomes = selected.map(r => options(r.baseline.passed).flatMap(b => options(r.alternative.passed).map(a => a-b)));
        const gain = outcomes.reduce((sum, choices) => sum + Math.min(...choices), 0);
        const regressions = outcomes.filter(choices => choices.includes(-1)).length;
        const known = selected.filter(r => r.baseline.passed !== null && r.alternative.passed !== null).length;
        const cost = selected.every(r => r.baseline.cost !== null && r.alternative.cost !== null)
          ? selected.reduce((v,r) => v + r.alternative.cost - r.baseline.cost, 0) : Infinity;
        if (known >= spec.minSupport && regressions <= spec.maxRegressions && (gain > 0 || (gain === 0 && cost < 0))) {
          eligible.push({rule:{kind:"threshold",feature,operator,cutoff},gain,cost,count:selected.length});
        }
      }
    }
    // Stable sort preserves the declared feature order, direction, and ascending cutoff on a complete numerical tie.
    eligible.sort((a,b) => b.gain - a.gain || (a.cost < b.cost ? -1 : a.cost > b.cost ? 1 : 0) || a.count - b.count);
    assert.deepEqual((await fit(cases, spec)).report.rule, eligible[0]?.rule ?? {kind:"baseline"});
  }
});

test("late rule updates recover omitted cases and refine only missing per-method outcomes and costs", async t => {
  const { root, batch, fit } = await local(t);
  const initial = await fit([]);
  const predict = async (f, rows) => learner.predictLearnedRule(root, f.runDirectory, f.fitSha256, await batch(rows));
  const update = async (f, p, reviews) => {
    const path = await batch(reviews);
    return learner.updateLearnedRule(root, f.runDirectory, f.fitSha256, p.runDirectory, p.predictionsSha256, path, sha(await readFile(path)));
  };
  const first = await predict(initial, [cold("one",1),cold("two",1),cold("full",1)]);
  const unrelated = await predict(initial, [cold("one",1),cold("stranger",1)]);
  const partial = {id:"one",baseline:assess(false,10),alternative:assess(null)};
  const full = {id:"full",baseline:assess(false,10),alternative:assess(true,4)};
  const a = await update(initial,first,[partial,full]);
  assert.deepEqual([a.report.rows,a.report.unreviewed,a.report.incomplete],[2,1,1]);
  const second = await predict(a,[cold("later",3)]);
  const b = await update(a,second,[]);
  assert.deepEqual([b.report.rows,b.report.unreviewed,b.report.incomplete],[2,2,1]);
  const mark = {id:"one",baseline:assess(null),alternative:assess(true)};
  await assert.rejects(update(b,unrelated,[mark]),/outstanding|packet/i);
  await assert.rejects(update(b,first,[{...partial,baseline:assess(true,10),alternative:assess(true)}]),/overwrite|conflict/i);
  await assert.rejects(update(b,first,[full]),/outstanding/i);
  const c = await update(b,first,[mark,{id:"two",baseline:assess(false,10),alternative:assess(true,9)}]);
  assert.deepEqual([c.report.rows,c.report.unreviewed,c.report.incomplete],[3,1,1]);
  assert.equal(c.report.evidence.lowerNetCorrect,3);
  const rest = {id:"one",baseline:assess(null,10),alternative:assess(null,3)};
  const d = await update(c,first,[rest]);
  assert.equal(d.report.evidence.costDelta,"-14");
  assert.equal((await update(c,first,[rest])).fitSha256,d.fitSha256);
  await assert.rejects(update(c,first,[mark]),/new|change/i);
  await assert.rejects(update(d,first,[rest]),/outstanding/i);
  await assert.rejects(update(d,second,[{id:"later",baseline:assess(null),alternative:assess(null)}]),/new|change/i);
  const final = await update(d,second,[{id:"later",baseline:assess(true,1),alternative:assess(false,30)}]);
  assert.deepEqual([final.report.rows,final.report.unreviewed,final.report.incomplete],[4,0,0]);
  assert.equal((await predict(final,[cold("new",1)])).rows,1);
  await assert.rejects(predict(final,[{...cold("alias",1),cohortSha256:sha("later")}]), /reuses/i);
  await writeFile(join(first.runDirectory,"cases.jsonl"),[cold("one",99),cold("two",1),cold("full",1)].map(r=>JSON.stringify(r)+"\n").join(""));
  await assert.rejects(update(b,first,[mark]),/case|digest|frozen/i);
});

test("exact mathematical integers may use JSON decimal and exponent notation without rounding or expansion", async t => {
  const { root, file } = await local(t);
  const s = await file(JSON.stringify({ ...config, minSupport: 1 }));
  const fixture = JSON.stringify(row("r",1,false,true));
  const fitValue = async (literal: string) => learner.fitLearnedRule(root,s,await file(fixture.replace('"length":1','"length":'+literal)));
  for (const [literal, expected] of [["1.0",1], ["-0.0e+938",0], ["1.000e3",1000], ["100e-2",1],
    ["9.007199254740991e15",Number.MAX_SAFE_INTEGER], ["-50.00e-1",-5]] as const) {
    const result = await fitValue(literal);
    assert.equal(result.report.rule.kind, "threshold");
    assert.ok(result.report.rule.cutoff === expected);
  }
  for (const literal of ["1.00000000000000001","9007199254740990.5","1e-600","1e"+("9".repeat(1500)),"1.0001","9007199254740992e0"]) {
    await assert.rejects(fitValue(literal), /integer/i);
  }
});

test("a full lineage still serves fresh predictions, rejects new registrations and accepts an already registered late review", async t => {
  const { root, batch, fit } = await local(t);
  let model = await fit([]);
  const empty = await batch([]);
  let first;
  for (let b = 0; b < 4; b++) {
    const path = await batch(Array.from({length:8192}, (_, i) => cold(String(b * 8192 + i),null)));
    const packet = await learner.predictLearnedRule(root, model.runDirectory, model.fitSha256, path);
    first ??= packet;
    model = await learner.updateLearnedRule(root,model.runDirectory,model.fitSha256,packet.runDirectory,packet.predictionsSha256,empty,sha(""));
  }
  assert.equal(model.report.unreviewed,32768);
  const path = await batch([cold("new",3)]);
  const fresh = await learner.predictLearnedRule(root,model.runDirectory,model.fitSha256,path);
  const count = (await readdir(join(root,"runs"))).length;
  await assert.rejects(learner.updateLearnedRule(root,model.runDirectory,model.fitSha256,fresh.runDirectory,fresh.predictionsSha256,empty,sha("")),/exposure/i);
  assert.equal((await readdir(join(root,"runs"))).length,count);
  const freshReview = await batch([{id:"new",baseline:assess(false),alternative:assess(true)}]);
  const recorded = await learner.updateLearnedRule(root,model.runDirectory,model.fitSha256,fresh.runDirectory,fresh.predictionsSha256,freshReview,sha(await readFile(freshReview)));
  assert.equal(recorded.status,"reviews-recorded");
  assert.equal(recorded.reason,"exposure-limit");
  assert.equal(recorded.report.reviewed,1);
  assert.equal(Object.hasOwn(recorded,"fitSha256"), false);
  const label = await batch([{id:"0",baseline:assess(false),alternative:assess(true)}]);
  const matured = await learner.updateLearnedRule(root,model.runDirectory,model.fitSha256,first.runDirectory,first.predictionsSha256,label,sha(await readFile(label)));
  assert.deepEqual([matured.report.rows,matured.report.unreviewed,matured.report.incomplete],[1,32767,1]);
});

test("at history capacity verified reviews survive with the merged evidence and original label bytes", async t => {
  const { root, batch, fit, file } = await local(t);
  const model = await fit(Array.from({length:8192},(_,i)=>row("t"+i,0,true,true)));
  const cases = [cold("new-a",3),cold("new-b",9)];
  const p = await learner.predictLearnedRule(root,model.runDirectory,model.fitSha256,await batch(cases));
  const raw = cases.toReversed().map(({id}) => JSON.stringify({id,baseline:assess(false,7),alternative:assess(true,2)})).join("\r\n");
  const r = await file(raw);
  const run = check => learner.updateLearnedRule(root,model.runDirectory,model.fitSha256,p.runDirectory,p.predictionsSha256,r,check);
  const before = (await readdir(join(root,"runs"))).length;
  await assert.rejects(run("f".repeat(64)), /digest/i);
  assert.equal((await readdir(join(root,"runs"))).length,before);
  const e = await run(sha(raw));
  assert.equal(e.reason,"history-row-limit");
  assert.equal(e.status,"reviews-recorded");
  assert.equal(Object.hasOwn(e,"fitSha256"),false);
  assert.deepEqual((await readdir(e.runDirectory)).sort(),["review.json","reviewed-rows.jsonl","reviews.jsonl"]);
  assert.equal(await readFile(join(e.runDirectory,"reviews.jsonl"),"utf8"),raw);
  const merged = await readFile(join(e.runDirectory,"reviewed-rows.jsonl"));
  assert.deepEqual(merged.toString().trim().split("\n").map(s=>JSON.parse(s)), cases.map(c=>({...c,baseline:assess(false,7),alternative:assess(true,2)})));
  assert.equal(sha(merged),e.report.reviewedRowsSha256);
  assert.equal(sha(await readFile(join(e.runDirectory,"review.json"))),e.reviewSha256);
  assert.equal((await run(sha(raw))).reviewSha256,e.reviewSha256);
});

test("history-byte fallback retains the prior known fields of a partially reviewed case", async t => {
  const { root, batch, fit } = await local(t);
  const names = Array.from({length:8},(_,i) => "intake".repeat(24) + i);
  const features = Object.fromEntries(names.map(name => [name,0]));
  const input = (id: string) => ({id, cohortSha256:sha(id),features});
  const rows = [];
  let bytes = 0;
  for (let i=0; ; i++) {
    const r = {...input("training"+i),baseline:assess(true,1),alternative:assess(true,2)};
    bytes += Buffer.byteLength(JSON.stringify(r)+"\n");
    if (bytes > 8*1024*1024-5000) break;
    rows.push(r);
  }
  const initial = await fit(rows,{...config,features:names});
  const cases = Array.from({length:12},(_,i) => input("new"+i));
  const p = await learner.predictLearnedRule(root,initial.runDirectory,initial.fitSha256,await batch(cases));
  const update = async (model, refs) => {
    const path = await batch(refs);
    return learner.updateLearnedRule(root,model.runDirectory,model.fitSha256,p.runDirectory,p.predictionsSha256,path,sha(await readFile(path)));
  };
  const waiting = await update(initial,[{id:"new0",baseline:assess(true,24),alternative:assess(null)}]);
  const e = await update(waiting,cases.map((r,i)=>({id:r.id,baseline:i===0?assess(null):assess(false,8),alternative:assess(true,9)})));
  assert.equal(e.status,"reviews-recorded");
  assert.equal(e.reason,"history-byte-limit");
  assert.equal(e.report.late,true);
  const merged = (await readFile(join(e.runDirectory,"reviewed-rows.jsonl"),"utf8")).trimEnd().split("\n").map(s=>JSON.parse(s));
  assert.equal(merged.length,12);
  assert.deepEqual(merged[0],{...cases[0],baseline:assess(true,24),alternative:assess(true,9)});
});
