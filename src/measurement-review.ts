import {lstat} from "node:fs/promises";
import {join} from "node:path";
import {digestImprovement as sha, encodeImprovement as encode} from "./improvement-store.ts";
import {readBounded, writeLocalArchive} from "./local-archive.ts";
import {readMeasurementDecision, updateMeasurementBytes} from "./measurement-calibration.ts";
import {digest, distinct, fields, integer, parse} from "./probe-input.ts";

const method = "measurement-review@1";
const referenceLimit = 16 * 1024;

function referenceOf(raw: Buffer, expected: {unit:string;targetSha256:string;evidenceSha256:string}) {
  const row = fields(parse(raw,"measurement reference"),["schemaVersion","unit","targetSha256","reference","evidenceSha256"],["outcome"]);
  if (row.schemaVersion !== 1 || row.unit !== expected.unit || row.targetSha256 !== expected.targetSha256) {
    throw new Error("Measurement reference version, unit or target identity differs.");
  }
  const reference = integer(row.reference,-1_000_000_000,1_000_000_000,"reference");
  const referenceEvidence = digest(row.evidenceSha256);
  let outcome: {residual:number;unchanged:boolean;contentPreserved:boolean;evidenceSha256:string} | null = null;
  if (row.outcome !== undefined) {
    const observed = fields(row.outcome,["residual","unchanged","contentPreserved","evidenceSha256"]);
    if (typeof observed.unchanged !== "boolean" || typeof observed.contentPreserved !== "boolean") {
      throw new Error("Observed preservation flags must be booleans.");
    }
    outcome = {residual:integer(observed.residual,-5_000_000_000,5_000_000_000,"observed residual"),
      unchanged:observed.unchanged,contentPreserved:observed.contentPreserved,evidenceSha256:digest(observed.evidenceSha256)};
  }
  distinct([expected.evidenceSha256,referenceEvidence,...(outcome ? [outcome.evidenceSha256] : [])],"independent evidence identities");
  return {reference,referenceEvidence,outcome};
}

async function derive(directory: string, decisionSha256: string, raw: Buffer, embedded: boolean) {
  const {caseData,margin,trainingEvidence,report:decision,files:decisionFiles} =
    await readMeasurementDecision(directory,decisionSha256,embedded ? "decision-" : "");
  const {reference,referenceEvidence,outcome} = referenceOf(raw,caseData);
  if (trainingEvidence.has(referenceEvidence) || (outcome && trainingEvidence.has(outcome.evidenceSha256))) {
    throw new Error("Independent reference or outcome evidence already appears in calibration.");
  }
  const {action,adjustment} = decision;
  const tol = caseData.tolerance;
  const expectedAction = reference > tol ? "decrease" : reference < -tol ? "increase" : "keep";
  const projectedResidual = adjustment === null ? null : reference + adjustment;

  function classify() {
    if (action === "review") return "deferred";
    if (action === expectedAction) return Math.abs(projectedResidual!) <= tol ? "correct" : "out-of-tolerance";
    if (expectedAction === "keep") return "unnecessary-change";
    return action === "keep" ? "missed-change" : "wrong-direction";
  }
  function assessDelivery() {
    if (!outcome) return "unobserved";
    if (!outcome.contentPreserved) return "failed";
    if (action === "review") return outcome.unchanged ? "held-for-review" : "failed";
    if (action !== expectedAction || Math.abs(outcome.residual) > tol) return "failed";
    return outcome.unchanged === (action === "keep") ? "passed" : "failed";
  }
  const eligible = caseData.profileSha256 !== null && caseData.measured !== null;
  const report = {targetSha256:caseData.targetSha256,unit:caseData.unit,decisionSha256,action,expectedAction,adjustment,
    reference,referenceEvidenceSha256:referenceEvidence,projectedResidual,classification:classify(),outcome,
    delivery:assessDelivery(),calibrationEligible:eligible};
  const reportBytes = encode(report);
  const receipt = encode({schemaVersion:1,method,decisionSha256,referenceSha256:sha(raw),reportSha256:sha(reportBytes)});
  const receiptSha256 = sha(receipt);
  const observation = eligible ? encode({schemaVersion:1,unit:caseData.unit,margin,observations:[{
    targetSha256:caseData.targetSha256,profileSha256:caseData.profileSha256,measured:caseData.measured,reference,
    evidenceSha256:receiptSha256,measurementEvidenceSha256:caseData.evidenceSha256,referenceEvidenceSha256:referenceEvidence}]}) : null;
  const files: Record<string,Buffer|string> = {"reference.json":raw,"report.json":reportBytes,"receipt.json":receipt};
  for (const [name,bytes] of Object.entries(decisionFiles)) files["decision-"+name]=bytes;
  if (observation !== null) files["observation.json"]=observation;
  return {files,report,receiptSha256,observation};
}

async function verified(directory: string, checksum: string) {
  const seal = await readBounded(join(directory,"receipt.json"),4096);
  if (sha(seal) !== digest(checksum)) throw new Error("Measurement review receipt digest differs.");
  const rec = fields(parse(seal,"measurement review receipt"),["schemaVersion","method","decisionSha256","referenceSha256","reportSha256"]);
  if (rec.schemaVersion !== 1 || rec.method !== method) throw new Error("Unsupported measurement review receipt.");
  const result = await derive(directory,digest(rec.decisionSha256),await readBounded(join(directory,"reference.json"),referenceLimit),true);
  if (result.receiptSha256 !== checksum) throw new Error("Measurement review replay differs.");
  for (const name of ["report.json","observation.json"]) {
    if (name === "observation.json" && result.observation === null) {
      const metadata = await lstat(join(directory,name)).catch((e: NodeJS.ErrnoException)=>{
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (metadata) throw new Error("Unexpected observation for an ineligible measurement review.");
    } else if (!(await readBounded(join(directory,name),referenceLimit)).equals(Buffer.from(result.files[name]))) {
      throw new Error("Archived measurement review " + name + " differs.");
    }
  }
  return result;
}

export async function reviewMeasurement(workspace: string, directory: string, checksum: string, path: string) {
  const result = await derive(directory,checksum,await readBounded(path,referenceLimit),false);
  const runDirectory = await writeLocalArchive(workspace,"measurement-review",result.files);
  return {runDirectory,receiptSha256:result.receiptSha256,report:result.report};
}

export async function replayMeasurementReview(directory: string, checksum: string) {
  const {report,receiptSha256} = await verified(directory,checksum);
  return {runDirectory:directory,receiptSha256,report};
}

export async function learnFromMeasurementReview(workspace: string, calibration: string, calibrationSha256: string,
    review: string, reviewSha256: string) {
  const {observation} = await verified(review,reviewSha256);
  if (observation === null) throw new Error("Learning requires a verified profile and a measured observation.");
  return updateMeasurementBytes(workspace,calibration,calibrationSha256,Buffer.from(observation));
}
