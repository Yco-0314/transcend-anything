import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync} from "node:fs";
import {mkdtemp,readFile,rename,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";

const digest = object => createHash("sha256").update(JSON.stringify(object)).digest("hex");

export async function runMeasurementDemo(cli, workspace) {
  const run = (...args) => JSON.parse(execFileSync(process.execPath,[cli,"--workspace",workspace,...args],{encoding:"utf8"}));
  const save = async (name,data) => {
    const path = join(workspace,name);
    await writeFile(path,JSON.stringify(data));
    return path;
  };
  const args = archive => [archive.runDirectory,archive.receiptSha256];
  const epoch = Date.UTC(2025,0,1);
  const profile = digest(["UTC export",process.version]);
  let calibration = run("measurement-calibrate",await save("training.json",{schemaVersion:1,unit:"ms",margin:0,observations:[]}));

  function example(name,offset,profileSha256 = profile) {
    const record = {name,ms:epoch+offset};
    const wire = new Date(record.ms).toUTCString();
    const targetSha256 = digest(record);
    const measurement = {schemaVersion:1,unit:"ms",targetSha256,profileSha256,tolerance:600,
      measured:Date.parse(wire)-epoch,evidenceSha256:digest([name,"wire",wire])};
    const reference = {schemaVersion:1,unit:"ms",targetSha256,reference:record.ms-epoch,
      evidenceSha256:digest([name,"source clock",record.ms])};
    return {record,measurement,reference};
  }

  for (const [name,offset] of [["whole second",1000],["last millisecond",1999]]) {
    const row = example(name,offset);
    const decision = run("measurement-decide",await save("case.json",row.measurement),...args(calibration));
    const review = run("measurement-review",...args(decision),await save("reference.json",row.reference));
    calibration = run("measurement-update-from-review",...args(calibration),...args(review));
  }
  const target = example("delivery",2250);
  const decision = run("measurement-decide",await save("case.json",target.measurement),...args(calibration));
  assert.equal(decision.report.action,"decrease");
  const delivered = {...target.record,ms:target.record.ms + decision.report.adjustment};
  const path = await save("delivered.json",delivered);
  const checked = JSON.parse(await readFile(path,"utf8"));
  const outcome = {residual:checked.ms-epoch,unchanged:digest(checked)===digest(target.record),
    contentPreserved:checked.name===target.record.name,evidenceSha256:digest(["delivered record",checked])};
  const review = run("measurement-review",...args(decision),await save("reference.json",{...target.reference,outcome}));
  assert.equal(review.report.delivery,"passed");
  const unknown = example("unverified origin",2250,null);
  const held = run("measurement-decide",await save("unknown.json",unknown.measurement),...args(calibration));
  assert.equal(held.report.action,"review");
  const intake = {schemaVersion:1,unit:"ms",observations:[{targetSha256:unknown.measurement.targetSha256,
    measured:unknown.measurement.measured,evidenceSha256:unknown.measurement.evidenceSha256,profileSha256:profile}]};
  const manifest = await save("intake.json",intake);
  const bound = run("measurement-decide",join(workspace,"unknown.json"),...args(calibration),"--intake",manifest,digest(intake));
  assert.equal(bound.report.action,"decrease");
  const mixed = await save("mixed.json",{...unknown.measurement,profileSha256:digest("different timestamp export")});
  const conflict = run("measurement-decide",mixed,...args(calibration),"--intake",manifest,digest(intake));
  assert.equal(conflict.report.intake.status,"conflicting-profile");
  await rm(manifest);
  assert.deepEqual(run("measurement-replay",...args(conflict)).report,conflict.report);

  const moved = join(workspace,"verified-delivery");
  await rename(review.runDirectory,moved);
  await rm(calibration.runDirectory,{recursive:true});
  await rm(decision.runDirectory,{recursive:true});
  const replay = run("measurement-review-replay",moved,review.receiptSha256);
  assert.deepEqual(replay.report,review.report);
  return {unit:"ms",interval:decision.report.interval,adjustment:decision.report.adjustment,actualResidual:outcome.residual,
    delivery:replay.report.delivery,unknown:held.report.action,bound:bound.report.action,conflict:conflict.report.action,
    reviewDirectory:moved,receiptSha256:review.receiptSha256};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const source = fileURLToPath(new URL("../src/cli.ts",import.meta.url));
  const cli = existsSync(source) ? source : fileURLToPath(new URL("../dist/cli.js",import.meta.url));
  console.log(JSON.stringify(await runMeasurementDemo(cli,await mkdtemp(join(tmpdir(),"ta-clock-demo-"))),null,2));
}
