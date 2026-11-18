import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";
import { synthesizeInt8Kernels } from "./int8-linear-synthesis.ts";
import { readVerifiedInt8Trial } from "./int8-linear-trial.ts";
import { int8SynthesisCheck } from "./int8-synthesis-check.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";

async function reconstruct(trialDirectory: string, trialReceiptSha256: string) {
  const trial = await readVerifiedInt8Trial(trialDirectory, trialReceiptSha256, true);
  if (trial.report.status === "failed") {
    return { report: { status: "trial-failed" as const, trialReceiptSha256, firstMismatch: trial.report.verification.firstMismatch } };
  }
  const { directC, factoredC, report: plan } = synthesizeInt8Kernels(trial.input.weights, trial.input.bias);
  const { source, coverage } = int8SynthesisCheck(trial.input);
  const report = { schemaVersion: 1, status: "generated" as const, trialReceiptSha256, plan, nativeCheck: coverage };
  const reportJson = encodeImprovement(report);
  const files = { "direct.c": directC, "factored.c": factoredC, "verify.c": source, "report.json": reportJson };
  const receipt = encodeImprovement({ schemaVersion: 1, method: "int8-linear-synthesis@1", trialReceiptSha256,
    directSha256: digestImprovement(directC), factoredSha256: digestImprovement(factoredC),
    verifierSha256: digestImprovement(source), reportSha256: digestImprovement(reportJson) });
  return { report, files, receipt };
}

export async function synthesizeInt8Trial(workspace: string, trialDirectory: string, trialReceiptSha256: string) {
  const result = await reconstruct(trialDirectory, trialReceiptSha256);
  if (!result.receipt) return { runDirectory: null, receiptSha256: null, report: result.report };
  const runDirectory = await writeLocalArchive(workspace, "int8-synthesis", { ...result.files, "receipt.json": result.receipt });
  return { runDirectory, receiptSha256: digestImprovement(result.receipt), report: result.report };
}

export async function replayInt8Synthesis(directory: string, checksum: string, trialDirectory: string) {
  if (!/^[0-9a-f]{64}$/u.test(checksum)) throw new Error("Invalid int8 synthesis receipt SHA-256.");
  const runDirectory = await realpath(directory);
  const bytes = await readBounded(join(runDirectory, "receipt.json"), 2048);
  if (digestImprovement(bytes) !== checksum) throw new Error("Int8 synthesis receipt SHA-256 differs.");
  const receipt = decodeUniqueJson(bytes, "int8 synthesis receipt");
  if (!receipt || typeof receipt !== "object" || !("trialReceiptSha256" in receipt) || typeof receipt.trialReceiptSha256 !== "string") {
    throw new Error("Invalid int8 synthesis receipt.");
  }
  const result = await reconstruct(trialDirectory, receipt.trialReceiptSha256);
  if (!result.receipt || !bytes.equals(Buffer.from(result.receipt))) throw new Error("Int8 synthesis receipt differs from reconstructed sources.");
  await Promise.all(Object.entries(result.files).map(async ([name, value]) => {
    const expected = Buffer.from(value);
    const file = await readBounded(join(runDirectory, name), expected.length);
    if (!expected.equals(file)) throw new Error("Int8 synthesis replay differs in " + name + ".");
  }));
  return { runDirectory, receiptSha256: checksum, report: result.report };
}
