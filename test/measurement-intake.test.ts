import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp,rename,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../src/cli.ts",import.meta.url));
const sha = (s:string) => createHash("sha256").update(s).digest("hex");

test("intake binds an observed reading to its actual acquisition chain before deciding or learning", async t=>{
  const ws = await mkdtemp(join(tmpdir(),"ta-intake-"));
  t.after(()=>rm(ws,{recursive:true,force:true}));
  const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[cli,"--workspace",ws,...args],
    {encoding:"utf8",stdio:["ignore","pipe","pipe"]}));
  const save=async(name:string,obj:unknown)=>{const path=join(ws,name);await writeFile(path,JSON.stringify(obj));return path;};
  const args=(result:{runDirectory:string;receiptSha256:string})=>[result.runDirectory,result.receiptSha256];
  const zip=sha("ZIP DOS"),pax=sha("PAX");
  const train=[zip,pax].map((profileSha256,i)=>({profileSha256,measured:i===0?30:10,reference:10,
    targetSha256:sha("cal-target"+i),evidenceSha256:sha("cal-evidence"+i)}));
  const cal=run("measurement-calibrate",await save("fit.json",{schemaVersion:1,unit:"ms",margin:0,observations:train}));
  const input={schemaVersion:1,unit:"ms",targetSha256:sha("archive"),profileSha256:pax,measured:30,
    tolerance:20,evidenceSha256:sha("readback")};
  const record={targetSha256:input.targetSha256,evidenceSha256:input.evidenceSha256,measured:input.measured,profileSha256:zip};
  const manifest={schemaVersion:1,unit:"ms",observations:[record]};
  const intake=await save("intake.json",manifest);
  const seal=sha(JSON.stringify(manifest));
  const decide=async(value:unknown)=>run("measurement-decide",await save("case.json",value),...args(cal),"--intake",intake,seal);
  const wrong=run("measurement-decide",await save("case.json",input),...args(cal));
  assert.equal(wrong.report.action,"decrease");
  const conflict=await decide(input);
  assert.equal(conflict.report.action,"review");
  assert.equal(conflict.report.profileSha256,null);
  assert.equal(conflict.report.intake.status,"conflicting-profile");
  const reference=await save("reference.json",{schemaVersion:1,unit:"ms",targetSha256:input.targetSha256,reference:10,evidenceSha256:sha("original")});
  const review=run("measurement-review",...args(conflict),reference);
  assert.equal(review.report.calibrationEligible,false);
  assert.throws(()=>run("measurement-update-from-review",...args(cal),...args(review)),/profile/i);
  for(const claim of [null,zip]){
    const found=await decide({...input,profileSha256:claim});
    assert.deepEqual([found.report.action,found.report.profileSha256,found.report.intake.claimedProfileSha256],["keep",zip,claim]);
  }
  for(const change of [{measured:31},{targetSha256:sha("other file")},{evidenceSha256:sha("other measurement")},{measured:null}]){
    const mismatched=await decide({...input,profileSha256:zip,...change});
    assert.equal(mismatched.report.action,"review");
    assert.equal(mismatched.report.profileSha256,null);
  }
  const duplicate={...manifest,observations:[record,{...record,profileSha256:pax}]};
  await save("intake.json",duplicate);
  assert.throws(()=>run("measurement-decide",join(ws,"case.json"),...args(cal),"--intake",intake,seal),/digest/i);
  assert.throws(()=>run("measurement-decide",join(ws,"case.json"),...args(cal),"--intake",intake,sha(JSON.stringify(duplicate))),/duplicate/i);
  const moved=join(ws,"portable");
  await rename(conflict.runDirectory,moved);
  await rm(join(ws,"runs"),{recursive:true});
  await rm(intake);
  assert.deepEqual(run("measurement-replay",moved,conflict.receiptSha256).report,conflict.report);
  await writeFile(join(moved,"intake.json"),"{}");
  assert.throws(()=>run("measurement-replay",moved,conflict.receiptSha256),/digest/i);
});
