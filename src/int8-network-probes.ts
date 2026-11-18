import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";
import { networkProbeBudget } from "./int8-network-profiles.ts";
import { compileInt8Network } from "./int8-network.ts";
import type { RequantizationMode } from "./int8-requantization.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { digest, distinct, fields, integer, label, limits, list, parse } from "./probe-input.ts";

function build(packet: Buffer, request: Buffer) {
  const raw = fields(parse(packet, "int8 network"), ["schemaVersion", "rounding", "layout", "layers", "inputs", "expected"],
    ["inferenceScope", "layerExamples"]);
  const parameters = fields(parse(request, "int8 probe request"), ["schemaVersion", "family", "probes"]);
  if (parameters.schemaVersion !== 1) throw new Error("Unsupported int8 probe request version.");
  const family = label(parameters.family, "family");
  const { inferenceScope, layerExamples, ...network } = raw;
  if (network.rounding !== "infer") throw new Error("Int8 probe export requires infer rounding.");
  if (inferenceScope !== undefined && inferenceScope !== "per-layer") throw new Error("Int8 probe export requires per-layer inference.");
  if (layerExamples !== undefined) throw new Error("For layerExamples, calibrate the network and pin its chosen layer modes before export.");
  // The seed validates dimensions, integer ranges, accumulator bounds and packet examples.
  // Its final-vector assessment belongs to this seed only; all free profiles appear in the catalog.
  const program = compileInt8Network({ ...network, rounding: "single-rounding" });
  const { inputFeatures: inputWidth, outputFeatures: outputWidth } = program.report.shape;
  const experiments = list(parameters.probes, 1, 1024, "probes").map(value => {
    const p = fields(value, ["id", "input", "cost"]);
    return { id: label(p.id, "ID"), cost: integer(p.cost, 1, 1_000_000_000, "cost"),
      input: list(p.input, inputWidth, inputWidth, "probe input").map(x => integer(x, -128, 127, "input")) };
  });
  distinct(experiments.map(p => p.id), "probe ID");
  // The network compiler has validated each optional override. Keep the same mask order
  // as per-layer calibration: the earliest free layer varies first.
  const layers = network.layers as { rounding?: RequantizationMode }[];
  let profiles: RequantizationMode[][] = [[]];
  for (const layer of layers) {
    const choices: RequantizationMode[] = layer.rounding ? [layer.rounding] : ["single-rounding", "double-rounding"];
    if (profiles.length * choices.length > 64) throw new Error("Int8 probe profile limit exceeded (64).");
    profiles = choices.flatMap(mode => profiles.map(prefix => [...prefix, mode]));
  }
  const coefficientsPerVector = program.report.coefficientsPerVector;
  const coefficientEvaluations = experiments.length * profiles.length * coefficientsPerVector;
  if (coefficientEvaluations > networkProbeBudget) throw new Error("Int8 probe coefficient work limit exceeded.");
  const probes = experiments.map(({ id, cost, input }) => ({
    id, cost, outcomes: profiles.map(modes => JSON.stringify(program.evaluateWithModes(input, modes))),
  }));
  const candidates = profiles.map(modes => modes.map(m => m === "single-rounding" ? "s" : "d").join(""));
  const catalog = JSON.stringify({ schemaVersion: 1, family, candidates, probes }) + "\n";
  if (Buffer.byteLength(catalog) > limits.catalog) throw new Error("Exported probe catalog byte limit exceeded.");
  const report = { schemaVersion: 1, family, profiles: profiles.length, probes: probes.length, coefficientsPerVector,
    coefficientEvaluations, inputWidth, outputWidth };
  const catalogSha256 = digestImprovement(catalog);
  const receipt = encodeImprovement({ schemaVersion: 1, method: "int8-network-probes@1",
    packetSha256: digestImprovement(packet), requestSha256: digestImprovement(request), catalogSha256, report });
  return { catalog, catalogSha256, report, receipt };
}

export async function exportInt8Probes(workspace: string, networkPath: string, requestPath: string) {
  const [packet, request] = await Promise.all([readBounded(networkPath, limits.catalog), readBounded(requestPath, limits.catalog)]);
  const { catalog, catalogSha256, report, receipt } = build(packet, request);
  const runDirectory = await writeLocalArchive(workspace, "int8-network-probes", {
    "packet.json": packet, "request.json": request, "catalog.json": catalog, "receipt.json": receipt,
  });
  return { runDirectory, catalogSha256, receiptSha256: digestImprovement(receipt), report };
}

export async function replayInt8Probes(path: string, checksum: string) {
  digest(checksum);
  const runDirectory = await realpath(path);
  const saved = await readBounded(join(runDirectory, "receipt.json"), limits.receipt);
  if (digestImprovement(saved) !== checksum) throw new Error("Int8 probe receipt SHA-256 differs.");
  const stored = fields(parse(saved, "int8 probe receipt"),
    ["schemaVersion", "method", "packetSha256", "requestSha256", "catalogSha256", "report"]);
  const [packet, request] = await Promise.all([
    readBounded(join(runDirectory, "packet.json"), limits.catalog), readBounded(join(runDirectory, "request.json"), limits.catalog),
  ]);
  if (digestImprovement(packet) !== stored.packetSha256 || digestImprovement(request) !== stored.requestSha256) {
    throw new Error("Int8 probe packet or request SHA-256 differs.");
  }
  const { catalog, catalogSha256, report, receipt } = build(packet, request);
  if (!saved.equals(Buffer.from(receipt))) throw new Error("Int8 probe receipt differs from replay.");
  const actual = await readBounded(join(runDirectory, "catalog.json"), Buffer.byteLength(catalog));
  if (!actual.equals(Buffer.from(catalog))) throw new Error("Int8 probe catalog differs from replay.");
  return { runDirectory, catalogSha256, receiptSha256: checksum, report };
}
