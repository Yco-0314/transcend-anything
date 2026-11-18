import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { parseExactIntegerJson } from "./exact-integer-json.ts";
import { evaluateInt8Linear } from "./int8-linear.ts";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";

type Objective = "storage" | "macs";
export type Int8LinearPacket = { weights: number[][]; bias: number[]; inputs: number[][]; expected: number[][] };
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const packetLimit = 4 * 1024 * 1024;

function objectiveOf(value: unknown): Objective {
  if (value !== "storage" && value !== "macs") throw new Error("Choose storage or macs as the int8 linear objective.");
  return value;
}

function trial(packet: Buffer, objective: Objective, exactIntegers: boolean) {
  const input = exactIntegers ? parseExactIntegerJson(utf8.decode(packet), "int8 linear packet")
    : decodeUniqueJson(packet, "int8 linear packet");
  const { report: measurements, denseC, sparseC } = evaluateInt8Linear(input);
  const metric = objective === "storage" ? "retainedBytes" : "macsPerVector";
  const kernel = measurements.status === "passed" ? (measurements.sparse[metric] < measurements.dense[metric] ? "sparse" : "dense") : null;
  const report = { ...measurements, selection: { objective, kernel } };
  const reportJson = encodeImprovement(report);
  const receipt = encodeImprovement({ schemaVersion: 1, method: "int8-linear@1", objective, packetSha256: digestImprovement(packet),
    reportSha256: digestImprovement(reportJson), denseSha256: digestImprovement(denseC), sparseSha256: digestImprovement(sparseC) });
  return { input: input as Int8LinearPacket, report, receipt, files: { "report.json": reportJson, "dense.c": denseC, "sparse.c": sparseC } };
}

export async function runInt8LinearTrial(workspace: string, packetPath: string, objective: unknown = "storage") {
  const target = objectiveOf(objective);
  const packet = await readBounded(packetPath, packetLimit);
  const result = trial(packet, target, true);
  const runDirectory = await writeLocalArchive(workspace, "int8-linear", { "packet.json": packet, "receipt.json": result.receipt, ...result.files });
  return { runDirectory, receiptSha256: digestImprovement(result.receipt), report: result.report };
}

export async function readVerifiedInt8Trial(directory: string, checksum: string, exactIntegers = false) {
  if (!/^[0-9a-f]{64}$/u.test(checksum)) throw new Error("Invalid int8 trial receipt SHA-256.");
  const runDirectory = await realpath(directory);
  const bytes = await readBounded(join(runDirectory, "receipt.json"), 2048);
  if (digestImprovement(bytes) !== checksum) throw new Error("Int8 trial receipt SHA-256 differs.");
  const receipt = decodeUniqueJson(bytes, "int8 linear receipt");
  if (!receipt || typeof receipt !== "object" || !("objective" in receipt) || !("packetSha256" in receipt)) {
    throw new Error("Invalid int8 trial receipt.");
  }
  const packet = await readBounded(join(runDirectory, "packet.json"), packetLimit);
  if (digestImprovement(packet) !== receipt.packetSha256) throw new Error("Int8 trial packet SHA-256 differs.");
  const result = trial(packet, objectiveOf(receipt.objective), exactIntegers);
  if (!bytes.equals(Buffer.from(result.receipt))) throw new Error("Int8 trial receipt differs from the reconstructed results.");
  await Promise.all(Object.entries(result.files).map(async ([name, generated]) => {
    const expected = Buffer.from(generated);
    const stored = await readBounded(join(runDirectory, name), expected.length);
    if (!stored.equals(expected)) throw new Error("Int8 trial replay differs in " + name + ".");
  }));
  return { runDirectory, receiptSha256: checksum, report: result.report, packet, input: result.input, denseC: result.files["dense.c"], sparseC: result.files["sparse.c"] };
}

export async function replayInt8LinearTrial(directory: string, checksum: string) {
  const { runDirectory, receiptSha256, report } = await readVerifiedInt8Trial(directory, checksum);
  return { runDirectory, receiptSha256, report };
}
