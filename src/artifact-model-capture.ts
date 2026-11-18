import { createHash } from "node:crypto";
import { basename, extname, join } from "node:path";
import { unrecognized } from "./artifact-format.ts";
import { readBounded } from "./local-archive.ts";
import { modelHeaderLimit, readModelHeaderFile, replayModelHeader, type ModelHeaderReader } from "./model-header-reader.ts";

export const modelCapability = "inspect-model-artifact";
const ggufMagic = Buffer.from("GGUF");
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

export type ModelArtifact = {
  kind: "file";
  name: string;
  bytes: number;
  headerBytes: number;
  headerSha256: string;
};

function formatObserver(name: string) {
  return async (reader: ModelHeaderReader, peek: (length: number) => Promise<Buffer>) => {
    const prefix = await peek(Math.min(8, reader.size));
    const extension = extname(name).toLowerCase();
    if (prefix.subarray(0, 4).equals(ggufMagic)) {
      const { observeGguf } = await import("./artifact-gguf.ts");
      return observeGguf(reader);
    }
    if (extension === ".safetensors"
        || (reader.size >= 9 && prefix.readBigUInt64LE(0) >= 2n && (await peek(9))[8] === 0x7b)) {
      const { observeSafetensors } = await import("./artifact-safetensors.ts");
      return observeSafetensors(reader);
    }
    if (extension === ".gguf") {
      const { observeGguf } = await import("./artifact-gguf.ts");
      return observeGguf(reader);
    }
    return unrecognized("Expected GGUF framing or a safetensors header.");
  };
}

function modelEvidence(artifact: ModelArtifact, observation: Record<string, unknown>) {
  const record = { schemaVersion: 2, capability: modelCapability, artifactBytes: artifact.bytes,
    headerBytes: artifact.headerBytes, headerSha256: artifact.headerSha256, observation };
  const evidenceId = "ev_" + sha256(json(record));
  return { evidenceId, raw: json({ ...record, evidenceId }) };
}

export async function captureModelObservation(path: string, signal?: AbortSignal) {
  const name = basename(path);
  const { size, header, observation } = await readModelHeaderFile(path, formatObserver(name), signal);
  const artifact: ModelArtifact = { kind: "file", name, bytes: size, headerBytes: header.length, headerSha256: sha256(header) };
  return { artifact, header, ...modelEvidence(artifact, observation) };
}

export async function replayModelObservation(directory: string, artifact: ModelArtifact) {
  const header = await readBounded(join(directory, "header.bin"), modelHeaderLimit);
  if (header.length !== artifact.headerBytes || sha256(header) !== artifact.headerSha256) {
    throw new Error("Model header digest differs.");
  }
  const observation = await replayModelHeader(header, artifact.bytes, formatObserver(artifact.name));
  return modelEvidence(artifact, observation);
}
