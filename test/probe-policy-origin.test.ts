import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { generateProbePolicy, openGeneratedPolicy, replayProbePolicy } from "../src/probe-policy.ts";
import { validatePolicyOrigin } from "../src/probe-policy-origin.ts";
import { catalogOf, emptyHistory } from "../src/probe-input.ts";

const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const raw=(x:unknown)=>Buffer.from(JSON.stringify(x)+"\n");
const parsed=(b:Buffer)=>JSON.parse(b.toString("utf8"));
const fixture = JSON.parse(gunzipSync(await readFile(new URL("./fixtures/probe-policy-v1.json.gz",import.meta.url))).toString());
async function workspace(t:TestContext) {
  const w=await mkdtemp(join(tmpdir(),"ta-probe-origin-"));
  t.after(()=>rm(w,{recursive:true,force:true}));
  return w;
}
async function restore(w:string,name:"policy"|"thirteen") {
  const entry=fixture.archives[name], dir=join(w,name);
  await mkdir(dir);
  for (const [file,id] of Object.entries(entry.files) as [string,string][]) {
    const bytes=JSON.stringify(fixture.objects[id],null,fixture.compact.includes(id) ? undefined : 2)+"\n";
    await writeFile(join(dir,file),bytes);
  }
  return {dir,sha:entry.receiptSha256 as string};
}
async function generated(w:string,strategy:"exact"|"fit") {
  const path=join(w,"inputs.json");
  const catalog=raw({schemaVersion:1,family:"registered",candidates:["a","b","c"],probes:["a","b","c"].map(id=>({
    id,cost:1,outcomes:["a","b","c"].map(c=>c===id?"yes":"no"),
  }))});
  const meta=catalogOf(catalog);
  const prior=raw({schemaVersion:1,scopeSha256:meta.scopeSha256,cases:[{caseId:"earlier",candidate:"c",
    catalogSha256:meta.catalogSha256,confirmationSha256:"1".repeat(64)}]});
  await writeFile(path,catalog);
  await writeFile(join(w,"original-history.json"),prior);
  const job=await generateProbePolicy(w,path,join(w,"original-history.json"),strategy);
  const snapshot=await openGeneratedPolicy(job.runDirectory,job.receiptSha256);
  assert.deepEqual(snapshot.catalog,catalog);
  assert.deepEqual(snapshot.prior,prior);
  assert.deepEqual(snapshot.report,job.report);
  assert.deepEqual(snapshot.reportBytes,await readFile(join(job.runDirectory,"report.json")));
  assert.deepEqual(await replayProbePolicy(job.runDirectory,job.receiptSha256),job);
  assert.ok(snapshot.witness);
  return {job,meta,prior,snapshot};
}

test("fitted and exact producers take their original prior through a portable snapshot", async t=>{
  const w=await workspace(t);
  for(const strategy of ["fit","exact"] as const){
    const {job,snapshot,prior,meta}=await generated(w,strategy);
    assert.ok(snapshot.witness);
    const bytes={receipt:snapshot.receipt,report:snapshot.reportBytes};
    const expected={method:strategy==="fit"?"probe-policy-fit@1":"probe-policy@2",receiptSha256:job.receiptSha256};
    assert.deepEqual(validatePolicyOrigin(meta,prior,snapshot.witness,bytes,job.receiptSha256),expected);
    assert.throws(()=>validatePolicyOrigin(meta,emptyHistory(meta.scopeSha256),snapshot.witness!,bytes,job.receiptSha256),/prior|origin/i);
    // Transport must keep all bound inputs, including semantically equal files with different bytes.
    assert.throws(()=>validatePolicyOrigin(meta,Buffer.concat([prior,Buffer.from(" ")]),snapshot.witness!,bytes,job.receiptSha256));
    assert.throws(()=>validatePolicyOrigin(meta,prior,Buffer.concat([snapshot.witness!,Buffer.from(" ")]),bytes,job.receiptSha256));
    assert.throws(()=>validatePolicyOrigin(meta,prior,snapshot.witness!,{...bytes,report:Buffer.concat([bytes.report,Buffer.from(" ")])},job.receiptSha256));
    assert.throws(()=>validatePolicyOrigin(meta,prior,snapshot.witness!,bytes,"0".repeat(64)));
    await rm(job.runDirectory,{recursive:true,force:true});
    assert.deepEqual(validatePolicyOrigin(meta,prior,snapshot.witness,bytes,job.receiptSha256),expected);
  }
});

test("a frozen v1 archive supplies its verified tree without a witness file; an unproven archive supplies none", async t=>{
  const w=await workspace(t);
  const old=await restore(w,"policy"), limited=await restore(w,"thirteen");
  const p=await openGeneratedPolicy(old.dir,old.sha), unknown=await openGeneratedPolicy(limited.dir,limited.sha);
  assert.equal(unknown.report.status,"unproven");
  assert.equal(unknown.witness,null);
  assert.ok(p.witness);
  const meta=catalogOf(p.catalog), bytes={receipt:p.receipt,report:p.reportBytes};
  assert.deepEqual(parsed(p.witness),{schemaVersion:1,catalogSha256:meta.catalogSha256,tree:p.report.tree});
  assert.equal(parsed(p.receipt).witnessSha256,undefined);
  assert.equal(validatePolicyOrigin(meta,p.prior,p.witness,bytes,old.sha).method,"probe-policy@1");
  const alt=parsed(p.witness);
  alt.tree.branches.reverse();
  assert.throws(()=>validatePolicyOrigin(meta,p.prior,raw(alt),bytes,old.sha),/tree|witness/i);
  assert.throws(()=>validatePolicyOrigin(catalogOf(unknown.catalog),unknown.prior,p.witness!,{
    receipt:unknown.receipt,report:unknown.reportBytes},limited.sha));
});

test("origin rejects a catalog substitution, report/tree mismatch and illegal receipt version or fields", async t=>{
  const w=await workspace(t);
  const {job,snapshot,meta,prior}=await generated(w,"fit");
  const witness=snapshot.witness!;
  const bytes={receipt:snapshot.receipt,report:snapshot.reportBytes};
  const other=catalogOf(raw({...parsed(snapshot.catalog),probes:parsed(snapshot.catalog).probes.toReversed()}));
  assert.throws(()=>validatePolicyOrigin(other,prior,witness,bytes,job.receiptSha256));
  const wrongWitness=raw({...parsed(witness),tree:{kind:"leaf",candidates:["a"]}});
  for(const mutate of [
    (r:Record<string,unknown>)=>({...r,method:"probe-policy-fit@2"}),
    (r:Record<string,unknown>)=>({...r,schemaVersion:2}),
    (r:Record<string,unknown>)=>({...r,witnessSha256:undefined}),
    (r:Record<string,unknown>)=>({...r,method:"probe-policy@1"}),
    (r:Record<string,unknown>)=>({...r,witnessSha256:hash(wrongWitness)}),
  ]){
    const altered=raw(mutate(parsed(bytes.receipt)));
    assert.throws(()=>validatePolicyOrigin(meta,prior,wrongWitness,{...bytes,receipt:altered},hash(altered)));
  }
  await writeFile(join(job.runDirectory,"witness.json"),wrongWitness);
  await assert.rejects(openGeneratedPolicy(job.runDirectory,job.receiptSha256),/witness/i);
});
