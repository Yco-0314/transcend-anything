import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const catalog = {schemaVersion:1, family:"archive-format-v1", candidates:["__proto__","B","C","D"], probes:[
  {id:"p0",cost:1,outcomes:["yes","no","no","no"]}, {id:"p1",cost:1,outcomes:["yes","yes","no","no"]},
  {id:"p2",cost:1,outcomes:["yes","no","yes","no"]}]};
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

async function bench(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),"ta-probes-")));
  t.after(() => rm(root,{recursive:true,force:true}));
  let serial = 0;
  async function file(content) {
    const path = join(root, "input-" + serial++ + ".json");
    await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
    return path;
  }
  function run(args: string[], status=0) {
    const r = spawnSync(process.execPath,[cli,"--workspace",root,...args],{encoding:"utf8",timeout:20000});
    assert.ifError(r.error);
    assert.equal(r.status,status,r.stderr || r.stdout);
    if (status === 2) { assert.equal(r.stdout,""); return r.stderr; }
    return JSON.parse(r.stdout);
  }
  async function observe(plan, outcome) {
    const answer = await file({schemaVersion:1,planSha256:plan.receiptSha256,probe:plan.report.next.probe,outcome});
    return run(["probe-observe",plan.runDirectory,plan.receiptSha256,answer]);
  }
  return {file,run,observe,root};
}

test("a paid observation narrows the plan; only a confirmed case teaches future experiments", async t => {
  const {file,run,observe} = await bench(t);
  const c = await file(catalog);
  const opts = {schemaVersion:1, caseId:"first-case", strategy:"balanced",budget:3};
  const plan = run(["probe-plan",c,await file(opts)]);
  assert.equal(plan.report.next.probe,"p1");
  const next = await observe(plan,"yes");
  assert.equal(next.report.spent,1);
  const end = await observe(next,"yes");
  assert.equal(end.report.status,"identified");
  assert.deepEqual(end.report.candidates,["__proto__"]);
  const confirm = await file({schemaVersion:1,caseId:opts.caseId,candidate:"__proto__",source:"Independent format manifest 37"});
  assert.match(run(["probe-learn",plan.runDirectory,plan.receiptSha256,confirm],2),/identif/i);
  const learned = run(["probe-learn",end.runDirectory,end.receiptSha256,confirm]);
  assert.equal(learned.report.status,"learned");
  const historyFile = join(learned.runDirectory,"history.json");
  const history = JSON.parse(await readFile(historyFile,"utf8"));
  assert.equal(history.cases[0].confirmationSha256,sha(await readFile(confirm)));
  assert.deepEqual(run(["probe-replay",learned.runDirectory,learned.receiptSha256]),learned);
  const repeated = run(["probe-learn",end.runDirectory,end.receiptSha256,confirm,"--history",historyFile]);
  assert.equal(repeated.report.status,"already-recorded");
  const args = ["probe-plan",c,await file({...opts,strategy:"learned"}),"--history",historyFile];
  assert.match(run(args,2),/case/i);
  const shifted = {...catalog,candidates:[...catalog.candidates].reverse(),probes:catalog.probes.map(q=>({...q,outcomes:[...q.outcomes].reverse()}))};
  const transfer = run(["probe-plan",await file(shifted),await file({...opts,caseId:"new-case",strategy:"learned"}),"--history",historyFile]);
  assert.equal(transfer.report.scopeSha256,plan.report.scopeSha256);
  assert.notEqual(transfer.report.catalogSha256,plan.report.catalogSha256);
  assert.deepEqual(transfer.report.next.branches.map(x=>x.mass).sort(),["2","3"]);
  assert.match(run(["probe-plan",await file({...shifted,family:"other"}),args[2],"--history",historyFile],2),/scope/i);
  await rm(c); await rm(confirm);
  assert.deepEqual(run(["probe-replay",end.runDirectory,end.receiptSha256]),end);
  await writeFile(join(learned.runDirectory,"history.json"),"{}");
  assert.match(run(["probe-replay",learned.runDirectory,learned.receiptSha256],2),/differ|history/i);
});

test("unknown outcomes, bound answers, initial paid observations and admission failures have distinct results", async t => {
  const {file,run,observe} = await bench(t);
  const c = await file(catalog);
  const opts = {schemaVersion:1,caseId:"new",strategy:"first",budget:2};
  const start = run(["probe-plan",c,await file(opts)]);
  const end = await observe(start,"not-in-catalog");
  assert.equal(end.report.status,"contradiction");
  assert.equal(end.report.spent,1);
  const seed = run(["probe-plan",c,await file({...opts,budget:1,initialObservations:[{probe:"p0",outcome:"no"}]})]);
  assert.equal(seed.report.status,"budget-exhausted");
  assert.equal(seed.report.remaining,0);
  const wrong = await file({schemaVersion:1,probe:"p0",outcome:"yes",planSha256:"0".repeat(64)});
  assert.match(run(["probe-observe",start.runDirectory,start.receiptSha256,wrong],2),/plan|SHA-256/i);
  assert.match(run(["probe-plan",c,await file('{"schemaVersion":1,"caseId":"C","strategy":"first","budget":2.00000000000000000000001}')],2),/integer/i);
  const raw = JSON.stringify(catalog);
  assert.match(run(["probe-plan",await file('{"schemaVersion":1,'+raw.slice(1)),await file(opts)],2),/duplicate/i);
  const twins = run(["probe-plan",await file({...catalog,probes:[catalog.probes[0]]}),await file({...opts,initialObservations:[{probe:"p0",outcome:"no"}]})]);
  assert.equal(twins.report.status,"equivalent-on-catalog");
  assert.equal(twins.report.candidates.length,3);
});

test("an independent probe can refute the last catalog candidate; replay and learning respect the audit", async t => {
  const {file,run,observe} = await bench(t);
  const c = await file(catalog);
  const task = {schemaVersion:1,caseId:"audit-case",strategy:"first",budget:2};
  const start = run(["probe-plan",c,await file(task)]);
  const end = await observe(start,"yes");
  const extra = {id:"outside",cost:2,outcomes:["one","two","two","three"]};
  const checks = await file({schemaVersion:1,planSha256:end.receiptSha256,checks:[extra,catalog.probes[0]]});
  const ref = {schemaVersion:1,caseId:task.caseId,checksSha256:sha(await readFile(checks)),source:"Independent external renderer",observations:[]};
  const audit = async (observations) => run(["probe-audit",end.runDirectory,end.receiptSha256,checks,await file({...ref,observations})]);
  const no = await audit([]);
  assert.equal(no.report.status,"unobserved");
  const refused = await audit([{probe:extra.id,outcome:"four"}]);
  assert.equal(refused.report.status,"refuted");
  assert.deepEqual(refused.report.firstMismatch,{probe:"outside",expected:"one",actual:"four",cost:2});
  assert.equal(refused.report.auditCost,2);
  const extended = JSON.parse(await readFile(join(refused.runDirectory,"extended-catalog.json"),"utf8"));
  assert.deepEqual(extended.probes,[...catalog.probes,extra]);
  const confirm = await file({schemaVersion:1,caseId:task.caseId,candidate:"__proto__",source:"Attested target configuration"});
  assert.match(run(["probe-learn",refused.runDirectory,refused.receiptSha256,confirm],2),/refuted|supported/i);
  assert.deepEqual(run(["probe-replay",refused.runDirectory,refused.receiptSha256]),refused);
  const good = await audit([{probe:"outside",outcome:"one"}]);
  assert.equal(good.report.status,"supported");
  const learned = run(["probe-learn",good.runDirectory,good.receiptSha256,confirm]);
  assert.equal(learned.report.auditSha256,good.receiptSha256);
  assert.deepEqual(run(["probe-replay",learned.runDirectory,learned.receiptSha256]),learned);
  await writeFile(join(learned.runDirectory,"references.json"),JSON.stringify(ref));
  assert.match(run(["probe-replay",learned.runDirectory,learned.receiptSha256],2),/differ|audit|supported/i);
});

test("a guaranteed operator can inspect the full policy and serve only plans that fit the remaining budget", async t => {
  const {file,run,observe} = await bench(t);
  const c = await file(catalog);
  const policy = run(["probe-policy",c]);
  assert.equal(policy.report.status,"proven");
  assert.equal(policy.report.worstCost,2);
  assert.equal(policy.report.tree.kind,"probe");
  assert.deepEqual(run(["probe-policy-replay",policy.runDirectory,policy.receiptSha256]),policy);
  const task = {schemaVersion:1,caseId:"deadline",strategy:"guaranteed",budget:1};
  const tight = run(["probe-plan",c,await file(task)]);
  assert.equal(tight.report.status,"insufficient-guaranteed-budget");
  assert.equal(tight.report.next,null);
  assert.equal(tight.report.guarantee.worstCost,2);
  const ok = run(["probe-plan",c,await file({...task,budget:2})]);
  assert.equal(ok.report.next.probe,policy.report.tree.nextProbe);
  assert.equal(ok.report.guarantee.source,"exact-search");
  for (const b of ok.report.next.branches) {
    const child = await observe(ok,b.outcome);
    assert.equal(child.report.guarantee.worstCost,1);
    assert.equal(child.report.guarantee.source,"parent-policy");
    assert.deepEqual(child.report.guarantee.work,{states:0,partitionChecks:0});
    assert.equal(child.report.remaining,1);
    for (const b2 of child.report.next.branches) {
      const leaf = await observe(child,b2.outcome);
      assert.equal(leaf.report.status,"identified");
      assert.equal(leaf.report.remaining,0);
      assert.equal(leaf.report.guarantee.worstCost,0);
    }
  }
  const big = await file({schemaVersion:1,candidates:Array.from({length:13},(_,i)=>String(i)),probes:[
    {id:"answer",cost:10,outcomes:Array.from({length:13},(_,i)=>String(i))}]});
  const large = run(["probe-plan",big,await file({...task,budget:100})]);
  assert.equal(large.report.status,"probe");
  assert.equal(large.report.guarantee.worstCost,10);
  assert.deepEqual((await observe(large,"12")).report.candidates,["12"]);
});

test("a task can spend the sum of more than one maximum-price probe", async t => {
  const {file,run,observe} = await bench(t);
  const c = await file({schemaVersion:1,candidates:["a","b","c","d"],probes:[
    {id:"top",cost:1_000_000_000,outcomes:["l","l","r","r"]},
    {id:"bottom",cost:1_000_000_000,outcomes:["l","r","l","r"]}]});
  const task = {schemaVersion:1,caseId:"large-cost",strategy:"guaranteed",budget:2_000_000_000};
  const enough = run(["probe-plan",c,await file(task)]);
  assert.equal(enough.report.guarantee.worstCost,2_000_000_000);
  const end = await observe(await observe(enough,"l"),"r");
  assert.equal(end.report.spent,2_000_000_000);
  assert.equal(end.report.remaining,0);
  const tight = run(["probe-plan",c,await file({...task,budget:1_999_999_999})]);
  assert.equal(tight.report.status,"insufficient-guaranteed-budget");
  assert.match(run(["probe-plan",c,await file({...task,budget:2**53})],2),/integer/i);
});

test("a policy witness can be checked independently, including unnecessary paid questions", async t => {
  const {file,run} = await bench(t);
  const c = await file(catalog);
  const policy = run(["probe-policy",c]);
  const witnessPath = join(policy.runDirectory,"witness.json");
  const checked = run(["probe-policy-check",c,witnessPath]);
  assert.equal(checked.report.worstCost,policy.report.worstCost);
  assert.deepEqual(checked.report.expectedCost,policy.report.expectedCost);
  assert.deepEqual(run(["probe-policy-check-replay",checked.runDirectory,checked.receiptSha256]),checked);

  const tiny = await file({schemaVersion:1,candidates:["A","B","C"],probes:[
    {id:"uninformative",cost:7,outcomes:["x","x","x"]},{id:"split",cost:3,outcomes:["0","0","1"]}]});
  const leaf = candidates => ({kind:"leaf",candidates});
  const split = {kind:"probe",nextProbe:"split",cost:3,branches:[
    {outcome:"0",node:leaf(["B","A"])},{outcome:"1",node:leaf(["C"])}]};
  const root = {kind:"probe",nextProbe:"uninformative",cost:7,branches:[{outcome:"x",node:split}]};
  const make = async tree => file({schemaVersion:1,catalogSha256:sha(await readFile(tiny)),tree});
  const witness = await make(root);
  const paid = run(["probe-policy-check",tiny,witness]);
  assert.equal(paid.report.worstCost,10);
  assert.equal(paid.report.behaviorClasses,2);
  assert.deepEqual(paid.report.candidateCosts.map(c=>c.cost),[10,10,10]);
  assert.match(run(["probe-policy-check",c,witness],2),/catalog/i);
  for (const bad of [leaf(["A","B","C"]),{...split,cost:1},{...split,branches:split.branches.slice(1)},
      {...split,branches:[...split.branches,{outcome:"extra",node:leaf(["C"])}]},
      {...split,branches:[{outcome:"0",node:leaf(["A"])},split.branches[1]]}]) {
    assert.match(run(["probe-policy-check",tiny,await make(bad)],2),/witness/i);
  }
  await writeFile(join(paid.runDirectory,"witness.json"),"{}");
  assert.match(run(["probe-policy-check-replay",paid.runDirectory,paid.receiptSha256],2),/witness|SHA-256/i);
});

test("a supplied tree can certify a usable budget after exact search hits its work limit", async t => {
  const {file,run} = await bench(t);
  const candidates = Array.from({length:24}, (_,i) => "case-" + i);
  const probes = candidates.slice(0,-1).map(id => ({id, cost:1, outcomes:candidates.map(c => c === id ? "yes" : "no")}));
  const c = await file({schemaVersion:1,candidates,probes});
  const exact = run(["probe-policy",c]);
  assert.equal(exact.report.status,"unproven");
  assert.ok(["work-limit","state-limit"].includes(exact.report.reason));
  const leaf = id => ({kind:"leaf", candidates:[id]});
  const tree = probes.reduceRight((node,p) => ({kind:"probe",nextProbe:p.id,cost:1,
    branches:[{outcome:"yes",node:leaf(p.id)},{outcome:"no",node}]}),leaf(candidates.at(-1)));
  const catalogSha256 = sha(await readFile(c));
  const witness = await file({schemaVersion:1,catalogSha256,tree});
  const history = await file({schemaVersion:1,scopeSha256:exact.report.scopeSha256,
    cases:[{caseId:"yesterday",candidate:candidates[0],catalogSha256,confirmationSha256:sha("attested")} ]});
  const check = run(["probe-policy-check",c,witness,"--history",history]);
  assert.equal(check.report.worstCost,23);
  assert.equal(check.report.behaviorClasses,24);
  assert.deepEqual(check.report.expectedCost,{numerator:"300",denominator:"25"});
  assert.deepEqual(run(["probe-policy-check-replay",check.runDirectory,check.receiptSha256]),check);
});

test("parallel confirmations converge in either arrival order and delayed labels cannot erase older cases", async t => {
  const {file,run,observe} = await bench(t);
  const c = await file(catalog);
  const start = async (caseId, h?) => run(["probe-plan",c,await file({schemaVersion:1,caseId,strategy:"first",budget:1}),
    ...(h ? ["--history",h] : [])]);
  const learn = (plan,path,h?) => run(["probe-learn",plan.runDirectory,plan.receiptSha256,path,...(h ? ["--history",h] : [])]);
  const confirm = caseId => file({schemaVersion:1,caseId,candidate:"__proto__",source:"Source "+caseId});
  const a = await observe(await start("a"),"yes"), b = await observe(await start("b"),"yes");
  const ca = await confirm("a"), cb = await confirm("b");
  const ha = join(learn(a,ca).runDirectory,"history.json"), hb = join(learn(b,cb).runDirectory,"history.json");
  const ab = learn(b,cb,ha), ba = learn(a,ca,hb);
  assert.equal(ab.report.historySha256,ba.report.historySha256);
  const d = await observe(await start("c",ha),"yes");
  assert.match(run(["probe-learn",d.runDirectory,d.receiptSha256,await confirm("c"),"--history",hb],2),/lost|changed/i);
  const later = learn(d,await confirm("c"),join(ab.runDirectory,"history.json"));
  assert.equal(later.report.cases,3);
});

test("a checked tree drives a portable session through observation, audit and confirmation", async t => {
  const {file,run,observe,root} = await bench(t);
  const c = await file(catalog);
  const leaf = id => ({kind:"leaf",candidates:[id]});
  const ask = (id,yes,no) => ({kind:"probe",nextProbe:id,cost:1,branches:[{outcome:"yes",node:yes},{outcome:"no",node:no}]});
  const tree = ask("p0",leaf("__proto__"),ask("p1",leaf("B"),ask("p2",leaf("C"),leaf("D"))));
  const witness = await file({schemaVersion:1,catalogSha256:sha(await readFile(c)),tree});
  const check = run(["probe-policy-check",c,witness]);
  const task = {schemaVersion:1,caseId:"portable",strategy:"checked",budget:3};
  const start = async options => run(["probe-plan-from-check",check.runDirectory,check.receiptSha256,await file(options)]);
  const tight = await start({...task,budget:2});
  assert.equal(tight.report.status,"insufficient-witness-budget");
  assert.equal(tight.report.guarantee.worstCost,3);
  assert.equal(tight.report.next,null);
  const paid = await start({...task,initialObservations:[{probe:"p2",outcome:"yes"}]});
  assert.deepEqual(paid.report.candidates,["__proto__","C"]);
  assert.equal(paid.report.guarantee.worstCost,1);
  const plan = await start(task);
  assert.equal(plan.report.next.probe,"p0");
  assert.equal(plan.report.policyCheckSha256,check.receiptSha256);
  assert.equal(plan.report.guarantee.source,"checked-witness");
  assert.match(run(["probe-plan",c,await file(task)],2),/checked|from-check/i);
  assert.match(run(["probe-plan-from-check",check.runDirectory,check.receiptSha256,await file({...task,strategy:"guaranteed"})],2),/checked/i);
  const partial = await observe(plan,"no");
  const moved = join(root,"copied-session");
  await cp(partial.runDirectory,moved,{recursive:true});
  await rm(check.runDirectory,{recursive:true});
  await rm(partial.runDirectory,{recursive:true});
  await rm(witness);
  const resumed = run(["probe-replay",moved,partial.receiptSha256]);
  assert.deepEqual(resumed.report,partial.report);
  assert.equal(resumed.report.next.probe,"p1");
  const unknown = await observe(resumed,"unseen");
  assert.equal(unknown.report.status,"contradiction");
  assert.equal(unknown.report.spent,2);
  const end = await observe(await observe(resumed,"no"),"yes");
  assert.deepEqual(end.report.candidates,["C"]);
  const panel = await file({schemaVersion:1,planSha256:end.receiptSha256,checks:[catalog.probes[2]]});
  const reference = await file({schemaVersion:1,checksSha256:sha(await readFile(panel)),caseId:task.caseId,
    source:"independent review",observations:[{probe:"p2",outcome:"yes"}]});
  const audit = run(["probe-audit",end.runDirectory,end.receiptSha256,panel,reference]);
  const confirm = await file({schemaVersion:1,caseId:task.caseId,candidate:"C",source:"verified record"});
  const learning = run(["probe-learn",audit.runDirectory,audit.receiptSha256,confirm]);
  assert.equal(learning.report.cases,1);
  assert.deepEqual(run(["probe-replay",learning.runDirectory,learning.receiptSha256]),learning);
  await writeFile(join(learning.runDirectory,"policy-check.json"),"{}");
  assert.match(run(["probe-replay",learning.runDirectory,learning.receiptSha256],2),/check|witness|receipt/i);
});

test("fitting a complete tree from earlier confirmations changes later queries and survives an independent check", async t => {
  const {file,run,observe} = await bench(t);
  const c = await file(catalog);
  const cold = run(["probe-policy-fit",c]);
  assert.equal(cold.report.status,"fitted");
  assert.equal(cold.report.tree.nextProbe,"p1");
  const history = await file({schemaVersion:1,scopeSha256:cold.report.scopeSha256,
    cases:Array.from({length:8},(_,i)=>({caseId:"past-"+i,candidate:"__proto__",catalogSha256:cold.report.catalogSha256,confirmationSha256:sha("source-"+i)}))});
  const trained = run(["probe-policy-fit",c,"--history",history]);
  assert.equal(trained.report.tree.nextProbe,"p0");
  assert.deepEqual(run(["probe-policy-replay",trained.runDirectory,trained.receiptSha256]),trained);
  const checked = run(["probe-policy-check",c,join(trained.runDirectory,"witness.json"),"--history",history]);
  assert.equal(checked.report.worstCost,trained.report.worstCost);
  assert.deepEqual(checked.report.expectedCost,trained.report.expectedCost);
  const task = {schemaVersion:1,caseId:"new-case",strategy:"checked",budget:trained.report.worstCost};
  const plan = run(["probe-plan-from-check",checked.runDirectory,checked.receiptSha256,await file(task)]);
  assert.equal(plan.report.historicalCases,8);
  assert.equal((await observe(plan,"yes")).report.status,"identified");
  assert.match(run(["probe-plan-from-check",checked.runDirectory,checked.receiptSha256,await file({...task,caseId:"past-0"})],2),/already|history/i);
  const linked = run(["probe-policy-check","--from-run",trained.runDirectory,trained.receiptSha256]);
  assert.equal(linked.report.policyReceiptSha256,trained.receiptSha256);
  assert.equal(linked.report.historicalCases,8);
  assert.deepEqual(linked.report.expectedCost,trained.report.expectedCost);
  assert.notEqual(linked.receiptSha256,checked.receiptSha256);
  assert.deepEqual(run(["probe-policy-check-replay",linked.runDirectory,linked.receiptSha256]),linked);
  const withOrigin = run(["probe-plan-from-check",linked.runDirectory,linked.receiptSha256,await file(task)]);
  assert.equal(withOrigin.report.policyReceiptSha256,trained.receiptSha256);
  assert.match(run(["probe-plan-from-check",linked.runDirectory,linked.receiptSha256,await file({...task,caseId:"past-0"})],2),/already|history/i);
  await rm(trained.runDirectory,{recursive:true});
  await rm(linked.runDirectory,{recursive:true});
  const finished = await observe(withOrigin,"yes");
  const confirmed = await file({schemaVersion:1,caseId:task.caseId,candidate:"__proto__",source:"independent label"});
  const applied = run(["probe-learn",finished.runDirectory,finished.receiptSha256,confirmed]);
  assert.equal(applied.report.policyReceiptSha256,withOrigin.report.policyReceiptSha256);
  assert.deepEqual(run(["probe-replay",applied.runDirectory,applied.receiptSha256]),applied);
  await writeFile(join(applied.runDirectory,"producer-report.json"),"{}");
  assert.match(run(["probe-replay",applied.runDirectory,applied.receiptSha256],2),/producer|policy|origin|SHA/i);
  await writeFile(join(checked.runDirectory,"prior.json"),"{}");
  assert.match(run(["probe-plan-from-check",checked.runDirectory,checked.receiptSha256,await file(task)],2),/differ|history|receipt/i);
});

test("a verified counterexample can expand the catalog using only measured outcomes", async t => {
  const {file,run,observe} = await bench(t);
  const c = await file(catalog);
  const task = await file({schemaVersion:1,caseId:"previously-unseen",strategy:"first",budget:1});
  const guess = await observe(run(["probe-plan",c,task]),"yes");
  assert.deepEqual(guess.report.candidates,["__proto__"]);
  const panel = await file({schemaVersion:1,planSha256:guess.receiptSha256,checks:catalog.probes});
  const answers = {schemaVersion:1,caseId:"previously-unseen",checksSha256:sha(await readFile(panel)),source:"External target fixture"};
  const audit = async obs => run(["probe-audit",guess.runDirectory,guess.receiptSha256,panel,await file({...answers,
    observations:obs.map(([probe,outcome])=>({probe,outcome}))})]);
  const extend = a => run(["probe-catalog-extend",a.runDirectory,a.receiptSha256,"E"]);
  const few = extend(await audit([["p1","other"]]));
  assert.equal(few.report.status,"incomplete");
  assert.deepEqual(few.report.missingProbeIds,["p0","p2"]);
  assert.deepEqual(run(["probe-catalog-extend-replay",few.runDirectory,few.receiptSha256]),few);
  const supported = await audit([["p1","yes"]]);
  assert.match(run(["probe-catalog-extend",supported.runDirectory,supported.receiptSha256,"E"],2),/refuted/i);
  const wrong = await audit([["p0","yes"],["p1","other"],["p2","no"]]);
  assert.equal(wrong.report.status,"refuted");
  const repaired = extend(wrong);
  assert.equal(repaired.report.status,"extended");
  assert.equal(repaired.report.auditSha256,wrong.receiptSha256);
  const newCatalog = join(repaired.runDirectory,"expanded-catalog.json");
  const expanded = JSON.parse(await readFile(newCatalog,"utf8"));
  assert.deepEqual(expanded.candidates,[...catalog.candidates,"E"]);
  assert.deepEqual(expanded.probes.map(p=>p.outcomes.at(-1)),["yes","other","no"]);
  await rm(wrong.runDirectory,{recursive:true});
  await rm(guess.runDirectory,{recursive:true});
  assert.deepEqual(run(["probe-catalog-extend-replay",repaired.runDirectory,repaired.receiptSha256]),repaired);
  const fit = run(["probe-policy-fit",newCatalog]);
  const checked = run(["probe-policy-check","--from-run",fit.runDirectory,fit.receiptSha256]);
  let fresh = run(["probe-plan-from-check",checked.runDirectory,checked.receiptSha256,
    await file({schemaVersion:1,caseId:"future",strategy:"checked",budget:fit.report.worstCost})]);
  while (fresh.report.next) fresh = await observe(fresh,expanded.probes.find(p=>p.id===fresh.report.next.probe).outcomes.at(-1));
  assert.deepEqual(fresh.report.candidates,["E"]);
  await writeFile(newCatalog,"{}");
  assert.match(run(["probe-catalog-extend-replay",repaired.runDirectory,repaired.receiptSha256],2),/catalog|replay/i);
});
