import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp,readFile,rename,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../src/cli.ts",import.meta.url));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("a sealed decision can learn from a separately verified review and preserve an unknown case", async t => {
  const ws = await mkdtemp(join(tmpdir(),"ta-measurement-review-"));
  t.after(()=>rm(ws,{recursive:true,force:true}));
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath,[cli,"--workspace",ws,...args],
    {encoding:"utf8",stdio:["ignore","pipe","pipe"]}));
  const save = async (name: string, data: unknown) => {
    const path = join(ws,name);
    await writeFile(path,JSON.stringify(data));
    return path;
  };
  const args = (archive: {runDirectory:string;receiptSha256:string}) => [archive.runDirectory,archive.receiptSha256];
  const profile = sha("capture-chain");
  const current = {schemaVersion:1,unit:"ms",targetSha256:sha("first"),profileSha256:profile,
    measured:30,tolerance:20,evidenceSha256:sha("audio and optical timing")};
  const calibration = run("measurement-calibrate",await save("zero.json",{schemaVersion:1,unit:"ms",margin:0,observations:[]}));
  const decision = run("measurement-decide",await save("case.json",current),...args(calibration));
  assert.equal(decision.report.action,"review");
  const reference = {schemaVersion:1,unit:"ms",targetSha256:current.targetSha256,reference:15,evidenceSha256:sha("injected shift")};
  const reviewPath = await save("ref.json",reference);
  const review = run("measurement-review",...args(decision),reviewPath);
  assert.equal(review.report.classification,"deferred");
  assert.equal(review.report.delivery,"unobserved");
  const updated = run("measurement-update-from-review",...args(calibration),...args(review));
  assert.equal(updated.report.observationCount,1);
  assert.throws(()=>run("measurement-update-from-review",...args(updated),...args(review)),/duplicate|already|repeated/i);
  const next = {...current,targetSha256:sha("second"),evidenceSha256:sha("second raw timing")};
  const reused = await save("reused.json",{...next,evidenceSha256:current.evidenceSha256});
  assert.throws(()=>run("measurement-decide",reused,...args(updated)),/calibration|training|evidence/i);
  const kept = run("measurement-decide",await save("second.json",next),...args(updated));
  assert.equal(kept.report.action,"keep");
  const secondRef = {...reference,targetSha256:next.targetSha256,evidenceSha256:sha("second reference")};
  const reusedReference = await save("reused-ref.json",{...secondRef,evidenceSha256:reference.evidenceSha256});
  assert.throws(()=>run("measurement-review",...args(kept),reusedReference),/already appears/i);
  assert.throws(()=>run("measurement-review",...args(kept),reviewPath),/identity|target/i);
  assert.throws(()=>run("measurement-review",...args(kept),join(ws,"second.json")),/field/i);
  const refWith = (outcome: unknown) => ({...secondRef,outcome});
  const outcome = {residual:15,unchanged:true,contentPreserved:true,evidenceSha256:sha("packet inspection")};
  const preserved = run("measurement-review",...args(kept),await save("ref.json",refWith(outcome)));
  assert.equal(preserved.report.classification,"correct");
  assert.equal(preserved.report.delivery,"passed");
  const wrong = run("measurement-review",...args(kept),await save("ref.json",refWith({...outcome,unchanged:false})));
  assert.equal(wrong.report.delivery,"failed");
  const copy = await save("ref.json",{...secondRef,evidenceSha256:next.evidenceSha256});
  assert.throws(()=>run("measurement-review",...args(kept),copy),/distinct|duplicate|independent/i);
  const unknown = {...next,targetSha256:sha("unknown"),profileSha256:null};
  const abstain = run("measurement-decide",await save("unknown.json",unknown),...args(updated));
  const unknownRef = {...reference,targetSha256:unknown.targetSha256,evidenceSha256:sha("masked independent reading")};
  const masked = run("measurement-review",...args(abstain),await save("u-ref.json",unknownRef));
  assert.throws(()=>run("measurement-update-from-review",...args(updated),...args(masked)),/profile|measurement|observation/i);
  const relocated = join(ws,"relocated");
  await rename(preserved.runDirectory,relocated);
  await rm(join(ws,"runs"),{recursive:true});
  assert.deepEqual(run("measurement-review-replay",relocated,preserved.receiptSha256).report,preserved.report);
  const packet = JSON.parse(await readFile(join(relocated,"observation.json"),"utf8"));
  assert.equal(packet.observations[0].evidenceSha256,preserved.receiptSha256);
  await writeFile(join(relocated,"observation.json"),"{}");
  assert.throws(()=>run("measurement-review-replay",relocated,preserved.receiptSha256),/differs|mismatch/i);
});

test("an in-tolerance output cannot conceal an unnecessary edit or a wrong signed decision", async t => {
  const {calibrateMeasurement,decideMeasurement} = await import("../src/measurement-calibration.ts");
  const {reviewMeasurement} = await import("../src/measurement-review.ts");
  const ws = await mkdtemp(join(tmpdir(),"ta-measurement-classify-"));
  t.after(()=>rm(ws,{recursive:true,force:true}));
  const path = join(ws,"input.json"), profileSha256=sha("instrument");
  await writeFile(path,JSON.stringify({schemaVersion:1,unit:"ticks",margin:0,observations:[{
    targetSha256:sha("training"),profileSha256,measured:0,reference:0,evidenceSha256:sha("training observation")}]}));
  const fit = await calibrateMeasurement(ws,path);
  for (const [measured,reference,residual,classification,delivery] of [
    [30,10,-20,"unnecessary-change","failed"],[-35,35,70,"wrong-direction","failed"],
    [0,65,65,"missed-change","failed"],[50,101,51,"out-of-tolerance","failed"],
    [-35,-40,-5,"correct","passed"],
  ] as const) {
    const targetSha256=sha("target "+measured);
    await writeFile(path,JSON.stringify({schemaVersion:1,unit:"ticks",targetSha256,profileSha256,measured,
      tolerance:20,evidenceSha256:sha("observed "+measured)}));
    const decided = await decideMeasurement(ws,path,fit.runDirectory,fit.receiptSha256);
    await writeFile(path,JSON.stringify({schemaVersion:1,unit:"ticks",targetSha256,reference,evidenceSha256:sha("independent "+reference),
      outcome:{residual,unchanged:measured===0,contentPreserved:true,evidenceSha256:sha("actual "+residual)}}));
    const reviewed = await reviewMeasurement(ws,decided.runDirectory,decided.receiptSha256,path);
    assert.equal(reviewed.report.classification,classification);
    assert.equal(reviewed.report.delivery,delivery);
  }
});
