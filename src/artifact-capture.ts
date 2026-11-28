import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { captureModelObservation, modelCapability, replayModelObservation, type ModelArtifact } from "./artifact-model-capture.ts";
import { localRunsDirectory, readBounded, writeLocalArchive } from "./local-archive.ts";
import { modelHeaderLimit } from "./model-header-reader.ts";

const artifactProvider = "ta-artifacts@1";
const javascriptProvider = "ta-javascript@1";
const javascript = "analyze-javascript-application";
const enrolled = "inspect-native-sections";
const nativeCode = "inspect-native-code";
const maxArtifactBytes = 48 * 1024 * 1024;
export const nativeSectionsEvidenceLimit = 16 * 1024 * 1024;
const maxEvidenceBytes = 64 * 1024 * 1024;
const manifestLimit = 64 * 1024;
const identifier = /^ev_[a-f0-9]{64}$/u;
const digest = /^[a-f0-9]{64}$/u;
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const json = (data: unknown) => JSON.stringify(data, null, 2) + "\n";

type Artifact = { kind: "file" | "directory"; name: string; bytes: number; sha256: string };
type CaptureEvidence = { provider: string; evidenceId: string; evidenceSha256: string; evidenceBytes: number };
type Capture = CaptureEvidence & (
  { schemaVersion: 1; capability: string; artifact: Artifact } |
  { schemaVersion: 2; capability: typeof modelCapability; artifact: ModelArtifact }
);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decode(bytes: Buffer) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export async function artifactCapabilities() {
  const { artifactProfiles } = await import("./artifact-observer.ts");
  return { provider: artifactProvider, evidenceLimitBytes: maxEvidenceBytes,
    capabilities: [{ id: javascript, family: "javascript", input: "A regular extracted JavaScript source directory",
      requirements: [] }, ...artifactProfiles(), { id: nativeCode, family: "native",
      input: "Linked thin 64-bit x86-64 or arm64 ELF or Mach-O",
      requirements: ["LLVM objdump"] }, { id: modelCapability, family: "model",
      input: "Local GGUF v2/v3 or safetensors file with a bounded header", requirements: [] }] };
}

async function localTarget(target: string) {
  if (!target || target.includes("\0")) throw new Error("Choose an explicit local target.");
  const path = resolve(target);
  const info = await lstat(path);
  if (!info.isFile() && !info.isDirectory()) throw new Error("The target must be a local regular file or directory.");
  return { path: await realpath(path), info };
}

function fileIdentity(path: string, data: Buffer): Artifact {
  return { kind: "file", name: basename(path), bytes: data.length, sha256: sha256(data) };
}

function enrollmentPath(runs: string, identity: Artifact) {
  return join(runs, ".artifact-enrollment", identity.sha256 + ".json");
}

export async function enrollArtifact(workspace: string, capability: string, target: string) {
  if (capability !== enrolled) throw new Error("This artifact capability does not use enrollment.");
  const { path } = await localTarget(target);
  const data = await readBounded(path, maxArtifactBytes);
  const { inspectArtifact } = await import("./artifact-observer.ts");
  const finding = inspectArtifact(capability, data);
  if (finding.format !== "elf" || finding.status !== "observed") throw new Error("Native section enrollment requires a valid observed ELF file.");
  const identity = fileIdentity(path, data);
  const runs = await localRunsDirectory(workspace);
  const file = enrollmentPath(runs, identity);
  await mkdir(join(runs, ".artifact-enrollment"), { recursive: true, mode: 0o700 });
  if (!(await lstat(join(runs, ".artifact-enrollment"))).isDirectory()) throw new Error("Invalid artifact enrollment directory.");
  const enrollment = { capability, sha256: identity.sha256, bytes: identity.bytes };
  try {
    await writeFile(file, json(enrollment), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST"
        || (await readBounded(file, manifestLimit)).toString("utf8") !== json(enrollment)) throw error;
  }
  return enrollment;
}

async function observedArtifact(workspace: string, capability: string, target: string, signal?: AbortSignal) {
  const { path, info } = await localTarget(target);
  if (capability === javascript) {
    if (!info.isDirectory()) throw new Error("JavaScript analysis requires an extracted regular source directory.");
    const runPath = relative(path, join(await realpath(workspace), "runs"));
    if (!isAbsolute(runPath) && runPath !== ".." && !runPath.startsWith(`..${sep}`)) {
      throw new Error("The JavaScript source tree contains the capture archive. Use a separate workspace.");
    }
    const { observeJavaScript } = await import("./analyze.ts");
    const observed = await observeJavaScript(path);
    return { artifact: { kind: "directory", name: basename(path), bytes: observed.bytes, sha256: observed.artifactSha256 } as Artifact,
      schemaVersion: 1 as const, provider: javascriptProvider, evidenceId: observed.facts.sourceEvidenceId, raw: observed.raw };
  }

  if (!info.isFile()) throw new Error("This artifact capability requires a regular file.");
  if (capability === modelCapability) {
    return { schemaVersion: 2 as const, provider: artifactProvider, ...await captureModelObservation(path, signal) };
  }
  const { artifactProfiles, inspectArtifact } = await import("./artifact-observer.ts");
  if (capability !== nativeCode && !artifactProfiles().some((item) => item.id === capability)) throw new Error("Unsupported artifact capability.");
  const data = await readBounded(path, maxArtifactBytes);
  const artifact = fileIdentity(path, data);
  if (capability === enrolled) {
    const runs = await localRunsDirectory(workspace);
    const expected = json({ capability, sha256: artifact.sha256, bytes: artifact.bytes });
    let authorized = false;
    try {
      authorized = (await readBounded(enrollmentPath(runs, artifact), manifestLimit)).toString("utf8") === expected;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!authorized) throw new Error("Artifact enrollment is required for the selected bytes.");
  }
  let observation;
  if (capability === nativeCode) {
    const { analyzeNativeCode } = await import("./native-code.ts");
    observation = await analyzeNativeCode(data, signal);
  } else if (capability === "inspect-linux-module") {
    const { inspectModuleImage } = await import("./linux-module-image.ts");
    observation = await inspectModuleImage(data, maxArtifactBytes, artifact.sha256, signal);
  } else {
    observation = inspectArtifact(capability, data);
  }
  const record = { schemaVersion: 1, capability, artifactSha256: artifact.sha256, observation };
  const evidenceId = "ev_" + sha256(json(record));
  return { artifact, schemaVersion: 1 as const, provider: artifactProvider, evidenceId, raw: json({ ...record, evidenceId }) };
}

export async function captureArtifact(workspace: string, capability: string, target: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const observed = await observedArtifact(workspace, capability, target, signal);
  signal?.throwIfAborted();
  const { artifact, provider, evidenceId, raw } = observed;
  const bytes = Buffer.from(raw);
  if (bytes.length > maxEvidenceBytes || !identifier.test(evidenceId)) throw new Error("Artifact observation exceeds its capture budget.");
  const evidenceSha256 = sha256(bytes);
  const capture: Capture = observed.schemaVersion === 2
    ? { schemaVersion: 2, provider, capability: modelCapability, artifact: observed.artifact, evidenceId,
        evidenceSha256, evidenceBytes: bytes.length }
    : { schemaVersion: 1, provider, capability, artifact: observed.artifact, evidenceId, evidenceSha256, evidenceBytes: bytes.length };
  const manifest = json(capture);
  const runDirectory = await writeLocalArchive(workspace, "artifact-capture", {
    "evidence.json": bytes, "capture.json": manifest, "capture.sha256": sha256(manifest) + "\n",
    ...(observed.schemaVersion === 2 ? { "header.bin": observed.header } : {}),
  }, signal);
  return { runDirectory, capture, raw };
}

export async function readArtifactCapture(directory: string) {
  const runDirectory = await realpath(directory);
  const [manifest, seal] = await Promise.all([
    readBounded(join(runDirectory, "capture.json"), manifestLimit),
    readBounded(join(runDirectory, "capture.sha256"), 65),
  ]);
  if (seal.toString("utf8") !== sha256(manifest) + "\n") throw new Error("Artifact capture manifest digest differs.");
  const capture = decode(manifest) as Capture;
  if (!object(capture) || typeof capture.capability !== "string"
      || capture.provider !== (capture.capability === javascript ? javascriptProvider : artifactProvider)
      || !object(capture.artifact) || capture.artifact.kind !== (capture.capability === javascript ? "directory" : "file")
      || !Number.isSafeInteger(capture.artifact.bytes) || capture.artifact.bytes < 0
      || !digest.test(capture.evidenceSha256) || !identifier.test(capture.evidenceId) || !Number.isSafeInteger(capture.evidenceBytes)
      || !validCaptureArtifact(capture)) {
    throw new Error("Invalid artifact capture manifest.");
  }
  const raw = await readBounded(join(runDirectory, "evidence.json"), maxEvidenceBytes);
  if (raw.length !== capture.evidenceBytes || sha256(raw) !== capture.evidenceSha256) throw new Error("Artifact evidence digest differs.");
  const evidence = decode(raw);
  if (!object(evidence) || (capture.schemaVersion === 1 && evidence.artifactSha256 !== capture.artifact.sha256)) {
    throw new Error("Artifact evidence identity differs.");
  }
  if (capture.schemaVersion === 2) {
    const reproduced = await replayModelObservation(runDirectory, capture.artifact);
    if (capture.evidenceId !== reproduced.evidenceId || !raw.equals(Buffer.from(reproduced.raw))) {
      throw new Error("Archived model observation differs from the recorded header.");
    }
  } else if (capture.capability === javascript) {
    const { readTaEvidencePacket } = await import("./javascript-source.ts");
    const packet = readTaEvidencePacket(raw.toString("utf8"));
    if (packet.facts.sourceEvidenceId !== capture.evidenceId) throw new Error("JavaScript evidence identity differs.");
  } else {
    const { evidenceId, ...record } = evidence;
    if (record.schemaVersion !== 1 || record.capability !== capture.capability || evidenceId !== capture.evidenceId || evidenceId !== "ev_" + sha256(json(record))) {
      throw new Error("Artifact evidence identity differs.");
    }
  }
  return { runDirectory, capture, evidence, raw: raw.toString("utf8"), evidenceBytes: raw };
}

function validCaptureArtifact(capture: Capture) {
  if (capture.schemaVersion === 1) {
    return capture.capability !== modelCapability && digest.test(capture.artifact.sha256);
  }
  if (capture.schemaVersion !== 2 || capture.capability !== modelCapability) return false;
  const { artifact } = capture;
  return !Object.hasOwn(artifact, "sha256") && typeof artifact.name === "string" && artifact.name.length > 0
    && basename(artifact.name) === artifact.name && !artifact.name.includes("\0")
    && typeof artifact.headerSha256 === "string" && digest.test(artifact.headerSha256)
    && Number.isSafeInteger(artifact.headerBytes) && artifact.headerBytes >= 0
    && artifact.headerBytes <= Math.min(modelHeaderLimit, artifact.bytes);
}
