import { join } from "node:path";
import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { bindMeasurementIntake, intakeLimit } from "./measurement-intake.ts";
import { digest, fields, integer, label, list, parse } from "./probe-input.ts";

const fitMethod = "measurement-calibration@1";
const decisionMethod = "measurement-decision@1";
const intakeDecisionMethod = "measurement-decision@2";
const maxValue = 1_000_000_000, maxRows = 4096, maxPackets = 65;
const packetLimit = 2 << 20, historyLimit = 8 << 20, caseLimit = 16 << 10;
const reportLimit = 2 << 20, receiptLimit = 4096;
type Files = Record<string, Buffer | string>;
type Profile = {profileSha256: string; observations: number; minError: number; maxError: number};
type Action = "increase" | "decrease" | "keep" | "review";
type Interval = [number, number];

function version(value: unknown) {
  if (value !== 1) throw new Error("Unsupported measurement schema version.");
}
function measurement(value: unknown) {
  return integer(value,-maxValue,maxValue,"measurement");
}
function allowance(value: unknown) {
  return integer(value,0,maxValue,"measurement allowance");
}

function trainingPacket(bytes: Buffer, initial: boolean) {
  if (bytes.length > packetLimit) throw new Error("Measurement packet byte limit exceeded.");
  const packet = fields(parse(bytes,"measurement calibration"),["schemaVersion","unit","margin","observations"]);
  version(packet.schemaVersion);
  const observations = list(packet.observations,initial ? 0 : 1,maxRows,"measurement observations").map(value => {
    const row = fields(value,["profileSha256","targetSha256","evidenceSha256","measured","reference"],
      ["measurementEvidenceSha256","referenceEvidenceSha256"]);
    const identities = [digest(row.evidenceSha256)];
    if ("measurementEvidenceSha256" in row || "referenceEvidenceSha256" in row) {
      identities.push(digest(row.measurementEvidenceSha256),digest(row.referenceEvidenceSha256));
    }
    return {
      profileSha256:digest(row.profileSha256), targetSha256:digest(row.targetSha256), identities,
      error:measurement(row.measured) - measurement(row.reference)
    };
  });
  return {unit:label(packet.unit,"measurement unit"),margin:allowance(packet.margin),observations};
}

function parseCase(bytes: Buffer) {
  const c = fields(parse(bytes,"measurement case"),
    ["schemaVersion","unit","targetSha256","profileSha256","measured","tolerance","evidenceSha256"]);
  version(c.schemaVersion);
  return {schemaVersion:1,unit:label(c.unit,"measurement unit"),targetSha256:digest(c.targetSha256),
    profileSha256:c.profileSha256 === null ? null : digest(c.profileSha256),
    measured:c.measured === null ? null : measurement(c.measured),tolerance:allowance(c.tolerance),
    evidenceSha256:digest(c.evidenceSha256)};
}

// Rebuild every ancestor receipt in order. Raw packet bytes, including whitespace,
// are bound at their own step so a relocated archive needs no original parent.
function fit(packets: Buffer[]) {
  if (!packets.length || packets.length > maxPackets ||
      packets.reduce((sum,b)=>sum+b.length,0) > historyLimit) throw new Error("Calibration history exceeds its limits.");
  const targets = new Set<string>(), evidence = new Set<string>(), profiles = new Map<string,Profile>();
  const files: Files = {};
  let unit = "", margin = 0, receiptSha256: string | null = null;
  function summary() {
    return {unit,margin,profileCount:profiles.size,observationCount:targets.size,profiles:[...profiles.values()]};
  }
  for (const [at, bytes] of packets.entries()) {
    const packet = trainingPacket(bytes,at === 0);
    if (at === 0) {
      unit = packet.unit;
      margin = packet.margin;
    } else if (packet.unit !== unit || packet.margin !== margin) throw new Error("Calibration unit or margin differs from its parent.");
    if (targets.size + packet.observations.length > maxRows) throw new Error("Calibration observation limit exceeded.");
    for (const row of packet.observations) {
      if (targets.has(row.targetSha256)) throw new Error("Duplicate calibration target.");
      targets.add(row.targetSha256);
      for (const identity of row.identities) {
        if (evidence.has(identity)) throw new Error("Duplicate calibration evidence.");
        evidence.add(identity);
      }
      const prior = profiles.get(row.profileSha256);
      if (prior) {
        prior.observations++;
        prior.minError = Math.min(prior.minError,row.error);
        prior.maxError = Math.max(prior.maxError,row.error);
      } else profiles.set(row.profileSha256,{profileSha256:row.profileSha256,observations:1,minError:row.error,maxError:row.error});
    }
    const report = encode(summary());
    const seal = encode({schemaVersion:1,method:fitMethod,packetCount:at + 1,parentSha256:receiptSha256,
      packetSha256:sha(bytes),reportSha256:sha(report)});
    files["packet-" + at + ".json"] = bytes;
    files["report.json"] = report;
    files["receipt.json"] = seal;
    receiptSha256 = sha(seal);
  }
  return {packets,targets,evidence,profiles,report:summary(),receiptSha256:receiptSha256!,files};
}
type Fit = ReturnType<typeof fit>;

function decision(calibration: Fit, bytes: Buffer, intake?: {raw:Buffer;sha256:string}) {
  const c = parseCase(bytes);
  const binding = intake && bindMeasurementIntake(c,intake.raw,intake.sha256);
  if (binding) c.profileSha256 = binding.effectiveProfileSha256;
  if (c.unit !== calibration.report.unit) throw new Error("Measurement case uses a different unit.");
  if (calibration.targets.has(c.targetSha256) || calibration.evidence.has(c.evidenceSha256)) {
    throw new Error("A held-out measurement cannot reuse a calibration target or its evidence.");
  }
  const profile = c.profileSha256 === null ? undefined : calibration.profiles.get(c.profileSha256);
  const margin = calibration.report.margin;
  function report(action: Action, reason: string, interval: Interval | null, adjustment: number | null) {
    return {...c,margin,calibrationSha256:calibration.receiptSha256,action,reason,interval,adjustment,
      ...(binding ? {intake:binding} : {})};
  }
  function assess() {
    if (c.measured === null) return report("review","missing-measurement",null,null);
    if (binding && binding.status !== "bound") return report("review",binding.status,null,null);
    if (!profile) return report("review","unverified-profile",null,null);
    const lo = c.measured - profile.maxError - margin;
    const hi = c.measured - profile.minError + margin;
    const interval: Interval = [lo,hi];
    if (lo >= -c.tolerance && hi <= c.tolerance) return report("keep","within-tolerance",interval,0);
    if (lo <= c.tolerance && hi >= -c.tolerance) return report("review","overlaps-tolerance",interval,null);
    if (hi - lo > 2 * c.tolerance) return report("review","correction-too-uncertain",interval,null);
    return report(lo > c.tolerance ? "decrease" : "increase","correctable",interval,-Math.floor((lo + hi)/2));
  }
  const outcome = assess();
  const raw = encode(outcome);
  const seal = encode({schemaVersion:1,method:binding ? intakeDecisionMethod : decisionMethod,
    calibrationSha256:calibration.receiptSha256,caseSha256:sha(bytes),reportSha256:sha(raw),
    ...(binding ? {intakeSha256:binding.intakeSha256} : {})});
  const files: Files = {"case.json":bytes,"report.json":raw,"receipt.json":seal};
  if (intake) files["intake.json"] = intake.raw;
  for (const [name,content] of Object.entries(calibration.files)) files["calibration-" + name] = content;
  return {caseData:c,margin,files,trainingEvidence:calibration.evidence,report:outcome,receiptSha256:sha(seal)};
}

async function readReceipt(dir: string, checksum: string, prefix: string) {
  const bytes = await readBounded(join(dir,prefix+"receipt.json"),receiptLimit);
  if (sha(bytes) !== digest(checksum)) throw new Error("Measurement receipt digest differs.");
  const r = fields(parse(bytes,"measurement receipt"),["schemaVersion","method","reportSha256"],
    ["packetCount","parentSha256","packetSha256","calibrationSha256","caseSha256","intakeSha256"]);
  version(r.schemaVersion);
  return r;
}

async function verifyResult(dir: string, prefix: string, checksum: string, state: {receiptSha256:string; files:Files}) {
  const report = await readBounded(join(dir,prefix+"report.json"),reportLimit);
  if (state.receiptSha256 !== checksum || !report.equals(Buffer.from(state.files["report.json"]))) {
    throw new Error("Measurement replay differs from archived evidence.");
  }
}
async function readFit(dir: string, checksum: string, prefix = "") {
  const receipt = await readReceipt(dir,checksum,prefix);
  if (receipt.method !== fitMethod) throw new Error("A calibration receipt is required.");
  const count = integer(receipt.packetCount,1,maxPackets,"calibration packet count");
  const packets: Buffer[] = [];
  let available = historyLimit;
  for (let at = 0; at < count; at++) {
    const raw = await readBounded(join(dir,prefix+"packet-"+at+".json"),Math.min(packetLimit,available));
    available -= raw.length;
    packets.push(raw);
  }
  const state = fit(packets);
  await verifyResult(dir,prefix,checksum,state);
  return state;
}
export async function readMeasurementDecision(dir: string, checksum: string, prefix = "") {
  if (!/^[a-z0-9-]{0,48}$/u.test(prefix)) throw new Error("Invalid embedded measurement prefix.");
  const receipt = await readReceipt(dir,checksum,prefix);
  if (receipt.method !== decisionMethod && receipt.method !== intakeDecisionMethod) throw new Error("A measurement decision receipt is required.");
  const calibration = await readFit(dir,digest(receipt.calibrationSha256),prefix+"calibration-");
  const intake = receipt.method === intakeDecisionMethod
    ? {raw:await readBounded(join(dir,prefix+"intake.json"),intakeLimit),sha256:digest(receipt.intakeSha256)} : undefined;
  const state = decision(calibration,await readBounded(join(dir,prefix+"case.json"),caseLimit),intake);
  await verifyResult(dir,prefix,checksum,state);
  return state;
}

async function publish<T>(workspace: string, result: {report:T; receiptSha256:string; files:Files}) {
  const runDirectory = await writeLocalArchive(workspace,"measurement",result.files);
  return {runDirectory,receiptSha256:result.receiptSha256,report:result.report};
}
export async function calibrateMeasurement(workspace: string, path: string) {
  return publish(workspace,fit([await readBounded(path,packetLimit)]));
}
export async function updateMeasurementBytes(workspace: string, dir: string, checksum: string, bytes: Buffer) {
  if (bytes.length > packetLimit) throw new Error("Measurement packet byte limit exceeded.");
  const packet = Buffer.from(bytes);
  const parent = await readFit(dir,checksum);
  return publish(workspace,fit([...parent.packets,packet]));
}
export async function updateMeasurement(workspace: string, dir: string, checksum: string, path: string) {
  return updateMeasurementBytes(workspace,dir,checksum,await readBounded(path,packetLimit));
}
export async function decideMeasurement(workspace: string, path: string, dir: string, checksum: string,
    manifest?: {path:string;sha256:string}) {
  const model = await readFit(dir,checksum);
  const intake = manifest ? {raw:await readBounded(manifest.path,intakeLimit),sha256:manifest.sha256} : undefined;
  return publish(workspace,decision(model,await readBounded(path,caseLimit),intake));
}
export async function replayMeasurement(dir: string, checksum: string) {
  const receipt = await readReceipt(dir,checksum,"");
  const result = receipt.method === fitMethod ? await readFit(dir,checksum) : await readMeasurementDecision(dir,checksum);
  return {runDirectory:dir,receiptSha256:checksum,report:result.report};
}
