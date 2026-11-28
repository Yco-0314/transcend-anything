import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { calibrateMeasurement, decideMeasurement, readMeasurementDecision, replayMeasurement,
  updateMeasurement, updateMeasurementBytes } from "../src/measurement-calibration.ts";

const id = (n: number) => n.toString(16).padStart(64,"0");
const row = (index: number, error: number, profile = id(1)) => ({
  targetSha256:id(100 + index), profileSha256:profile,
  evidenceSha256:id(1000 + index), measured:35 + error, reference:35
});
const pack = (...observations: ReturnType<typeof row>[]) => ({schemaVersion:1, unit:"ms", margin:0, observations});
const sample = (measured: number | null, tolerance = 20, profileSha256: string | null = id(1)) => ({
  schemaVersion:1, unit:"ms", targetSha256:id(999), profileSha256, evidenceSha256:id(9999), measured, tolerance
});
async function scratch(t: {after: (f: ()=>Promise<void>)=>void}) {
  const workspace = await mkdtemp(join(tmpdir(),"ta-measurement-"));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  const path = join(workspace,"request.json");
  async function request(data: unknown) { await writeFile(path,JSON.stringify(data)); return path; }
  return {workspace,request};
}

test("integer decisions use the entire signed-error interval for both the action and residual", async t => {
  const {workspace,request} = await scratch(t);
  const fit = await calibrateMeasurement(workspace,await request(pack(row(1,-2),row(2,3))));
  assert.equal(fit.report.profileCount,1);
  for (const [value,action,adjustment,interval] of [
    [18,"keep",0,[15,20]], [19,"review",null,[16,21]], [24,"decrease",-23,[21,26]],
    [-17,"keep",0,[-20,-15]], [-19,"review",null,[-22,-17]], [-23,"increase",24,[-26,-21]],
    [null,"review",null,null]
  ] as const) {
    const decision = await decideMeasurement(workspace,await request(sample(value)),fit.runDirectory,fit.receiptSha256);
    assert.deepEqual([decision.report.action,decision.report.adjustment,decision.report.interval],[action,adjustment,interval]);
  }
  for (const profile of [null,id(2)]) {
    const decision = await decideMeasurement(workspace,await request(sample(200,20,profile)),fit.runDirectory,fit.receiptSha256);
    assert.equal(decision.report.action,"review");
    assert.equal(decision.report.interval,null);
  }
  const broad = await calibrateMeasurement(workspace,await request({...pack(row(3,0)),margin:21}));
  const excessive = await decideMeasurement(workspace,await request(sample(100)),broad.runDirectory,broad.receiptSha256);
  assert.equal(excessive.report.action,"review");
  assert.deepEqual(excessive.report.interval,[79,121]);
});

test("updates and decisions carry the exact initial and subsequent packets through portable offline replay", async t => {
  const {workspace,request} = await scratch(t);
  const start = await calibrateMeasurement(workspace,await request(pack()));
  const first = await updateMeasurement(workspace,start.runDirectory,start.receiptSha256,await request(pack(row(0,15))));
  const second = await updateMeasurementBytes(workspace,first.runDirectory,first.receiptSha256,Buffer.from(JSON.stringify(pack(row(1,-7,id(2))))));
  assert.equal(second.report.observationCount,2);
  const moved = join(workspace,"new-location");
  await rename(second.runDirectory,moved);
  const s = sample(12,2,id(2));
  const decision = await decideMeasurement(workspace,await request(s),moved,second.receiptSha256);
  const local = join(workspace,"decision");
  await rename(decision.runDirectory,local);
  await rm(join(workspace,"runs"),{recursive:true});
  assert.deepEqual((await replayMeasurement(moved,second.receiptSha256)).report,second.report);
  await rm(moved,{recursive:true});
  const saved = await readMeasurementDecision(local,decision.receiptSha256);
  assert.deepEqual(saved.caseData,s);
  assert.equal(saved.margin,0);
  assert.equal(saved.report.adjustment,-19);
  assert.deepEqual((await replayMeasurement(local,decision.receiptSha256)).report,decision.report);
  const embedded = join(workspace,"embedded");
  await mkdir(embedded);
  for (const [name,bytes] of Object.entries(saved.files)) await writeFile(join(embedded,"decision-"+name),bytes);
  assert.deepEqual((await readMeasurementDecision(embedded,decision.receiptSha256,"decision-")).report,decision.report);
  const newestPacket = Object.keys(saved.files).find(k=>Buffer.from(saved.files[k]).toString() === JSON.stringify(pack(row(1,-7,id(2)))))!;
  const bytes = await readFile(join(local,newestPacket));
  await writeFile(join(local,newestPacket),Buffer.concat([bytes,Buffer.from(" ")]));
  await assert.rejects(replayMeasurement(local,decision.receiptSha256));
});

test("rejects leakage, duplicate reviews, bad units and corrections submitted as parent calibrations", async t => {
  const {workspace,request} = await scratch(t);
  const r = row(0,0);
  const fit = await calibrateMeasurement(workspace,await request(pack(r)));
  for (const update of [pack(r), pack({...row(1,1),evidenceSha256:r.evidenceSha256}),
    {...pack(row(1,1)),margin:1}, {...pack(row(1,1)),unit:"us"}, pack(), pack(row(1,1),row(1,1))]) {
    await assert.rejects(updateMeasurement(workspace,fit.runDirectory,fit.receiptSha256,await request(update)));
  }
  for (const change of [{targetSha256:r.targetSha256},{evidenceSha256:r.evidenceSha256},{unit:"us"},
    {measured:0.5},{garbage:true},{schemaVersion:2},{measured:1_000_000_001},{tolerance:-1}]) {
    await assert.rejects(decideMeasurement(workspace,await request({...sample(1),...change}),fit.runDirectory,fit.receiptSha256));
  }
  const decision = await decideMeasurement(workspace,await request(sample(1)),fit.runDirectory,fit.receiptSha256);
  await assert.rejects(updateMeasurement(workspace,decision.runDirectory,decision.receiptSha256,await request(pack(row(1,0)))));
  await assert.rejects(replayMeasurement(fit.runDirectory,id(123)));
});

test("uses the integer deadband and respects exactly the maximum permitted residual width", async t => {
  const {workspace,request} = await scratch(t);
  const fit = await calibrateMeasurement(workspace,await request({...pack(row(0,1)),margin:2}));
  for (let measured = -6; measured <= 8; measured++) {
    for (const tolerance of [0,1,2,3]) {
      const truths = [measured-3,measured-2,measured-1,measured,measured+1];
      const {report} = await decideMeasurement(workspace,await request(sample(measured,tolerance)),
        fit.runDirectory,fit.receiptSha256);
      const keeps = truths.every(v=>Math.abs(v)<=tolerance);
      const sharedDirection = truths.every(v=>v>tolerance) || truths.every(v=>v < -tolerance);
      const feasible = Array.from({length:31},(_,i)=>i-15).filter(c=>truths.every(v=>Math.abs(v+c)<=tolerance));
      if (keeps) assert.deepEqual([report.action,report.adjustment],["keep",0]);
      else if (sharedDirection && feasible.length) {
        assert.ok(feasible.includes(report.adjustment!));
        assert.equal(report.action,report.adjustment! < 0 ? "decrease" : "increase");
      } else assert.deepEqual([report.action,report.adjustment],["review",null]);
    }
  }
});

test("limits training rows and input bytes and binds report and case files on replay", async t => {
  const {workspace,request} = await scratch(t);
  const many = Array.from({length:4096},(_,i)=>row(i,0));
  const fit = await calibrateMeasurement(workspace,await request(pack(...many)));
  assert.equal(fit.report.observationCount,4096);
  await assert.rejects(updateMeasurement(workspace,fit.runDirectory,fit.receiptSha256,await request(pack(row(5000,0)))),/observation limit/);
  await assert.rejects(updateMeasurementBytes(workspace,fit.runDirectory,fit.receiptSha256,Buffer.alloc((2<<20)+1)),/byte limit/);
  const safeCase = {...sample(0),targetSha256:id(100_000),evidenceSha256:id(100_001)};
  const decision = await decideMeasurement(workspace,await request(safeCase),fit.runDirectory,fit.receiptSha256);
  await writeFile(join(decision.runDirectory,"case.json"),JSON.stringify({...safeCase,measured:1}));
  await assert.rejects(replayMeasurement(decision.runDirectory,decision.receiptSha256));
  await writeFile(join(fit.runDirectory,"report.json"),"{}");
  await assert.rejects(replayMeasurement(fit.runDirectory,fit.receiptSha256));
});

test("decision-derived updates bind the original measurement and reference identities across future trials", async t => {
  const {workspace,request} = await scratch(t);
  const r = {...row(0,3),measurementEvidenceSha256:id(800),referenceEvidenceSha256:id(801)};
  const fit = await calibrateMeasurement(workspace,await request(pack(r)));
  for (const used of [r.evidenceSha256,r.measurementEvidenceSha256,r.referenceEvidenceSha256]) {
    await assert.rejects(updateMeasurement(workspace,fit.runDirectory,fit.receiptSha256,
      await request(pack({...row(1,0),evidenceSha256:used}))));
    await assert.rejects(decideMeasurement(workspace,await request({...sample(1),evidenceSha256:used}),fit.runDirectory,fit.receiptSha256));
  }
  const fresh = await decideMeasurement(workspace,await request(sample(1)),fit.runDirectory,fit.receiptSha256);
  const verified = await readMeasurementDecision(fresh.runDirectory,fresh.receiptSha256);
  assert.deepEqual(verified.trainingEvidence,new Set([r.evidenceSha256,r.measurementEvidenceSha256,r.referenceEvidenceSha256]));
  for (const invalid of [{...r,measurementEvidenceSha256:undefined},{...r,referenceEvidenceSha256:r.measurementEvidenceSha256},
    {...r,referenceEvidenceSha256:r.evidenceSha256}]) {
    await assert.rejects(calibrateMeasurement(workspace,await request(pack(invalid))));
  }
});
