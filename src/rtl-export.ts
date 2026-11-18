import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { qualifyLogic } from "./logic-trial.ts";

const inputLimit = 256 * 1024;
const manifestLimit = 32 * 1024;
const rtlLimit = 256 * 1024;
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

type Expression = ReturnType<typeof qualifyLogic>["report"]["outputs"][number]["candidate"]["expression"];
const binaryOperator = { and: "&", or: "|", xor: "^" };

function emit(value: Expression, ports: Map<string, string>): string {
  if (typeof value === "boolean") return value ? "1'b1" : "1'b0";
  if (typeof value === "string") return ports.get(value);
  const [op, left, right] = value;
  if (op === "not") return `(~${emit(left, ports)})`;
  return `(${emit(left, ports)} ${binaryOperator[op]} ${emit(right, ports)})`;
}

function assemble(input: Buffer) {
  const { inputs, report: logic } = qualifyLogic(input);
  if (logic.status !== "ready") return { status: "rejected" as const, logic };
  const ports = {
    inputs: inputs.map((name, index) => ({ name, port: "ta_in_" + index })),
    outputs: logic.outputs.map(({ name }, index) => ({ name, port: "ta_out_" + index })),
  };
  const module = "ta_candidate";
  const names = new Map(ports.inputs.map(({ name, port }) => [name, port]));
  const declarations = [...ports.inputs.map(({ port }) => "  input wire " + port),
    ...ports.outputs.map(({ port }) => "  output wire " + port)];
  const assignments = logic.outputs.map(({ candidate }, index) =>
    `  assign ${ports.outputs[index].port} = ${emit(candidate.expression, names)};`);
  const source = [
    "`default_nettype none", `module ${module}(`, declarations.join(",\n"), ");", ...assignments,
    "endmodule", "`default_nettype wire", "",
  ].join("\n");
  if (Buffer.byteLength(source) > rtlLimit) throw new Error("Generated RTL exceeds its byte budget.");
  const build = { schemaVersion: 1, method: "logic-rtl@1", logicMethod: logic.method, module,
    inputSha256: logic.inputSha256, logicSha256: hash(json(logic)), hdlSha256: hash(source), ports };
  return { status: "ready" as const, build, source, logic };
}

export async function exportLogicRtl(workspace: string, path: string) {
  const input = await readBounded(path, inputLimit);
  const result = assemble(input);
  if (result.status === "rejected") return result;
  const { build, source } = result;
  const runDirectory = await writeLocalArchive(workspace, "rtl-build", {
    "input.json": input, "build.json": json(build), "candidate.sv": source,
  });
  return { status: result.status, runDirectory, build };
}

export async function replayLogicRtl(directory: string) {
  const runDirectory = await realpath(directory);
  const [input, manifest, hdl] = await Promise.all([
    readBounded(join(runDirectory, "input.json"), inputLimit),
    readBounded(join(runDirectory, "build.json"), manifestLimit),
    readBounded(join(runDirectory, "candidate.sv"), rtlLimit),
  ]);
  const result = assemble(input);
  if (result.status !== "ready" || !manifest.equals(Buffer.from(json(result.build))) || !hdl.equals(Buffer.from(result.source))) {
    throw new Error("Archived RTL differs from its qualified logic input.");
  }
  return { status: result.status, runDirectory, build: result.build };
}
