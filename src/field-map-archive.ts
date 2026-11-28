import { join } from "node:path";
import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { digest, fields, list, parse } from "./probe-input.ts";
import { auditFieldMap, fitFieldMap } from "./field-map.ts";

const inputLimit = 8 << 20, reportLimit = 1 << 20;
const planMethod = "field-map-plan@1", auditMethod = "field-map-audit@1";

function plan(taskBytes: Buffer, batches: unknown[]) {
  const task = fields(parse(taskBytes, "field mapping task"), ["schemaVersion","targetSha256","inputs","outputs","budget","observations"]);
  const history: unknown[] = [];
  let report = fitFieldMap(task);
  const taskSha256 = sha(taskBytes);
  function receipt() {
    return encode({schemaVersion:1, method:planMethod, taskSha256, historySha256:sha(encode(history)), reportSha256:sha(encode(report))});
  }
  let seal = receipt();
  for (const entry of list(batches, 0, 16, "field mapping rounds")) {
    const batch = fields(entry, ["planSha256","observations"]);
    if (batch.planSha256 !== sha(seal) || report.status !== "observations-needed") throw new Error("Field observation plan identity or status differs.");
    const answers = list(batch.observations, 1, report.queries.length, "requested observations");
    for (const [index, answer] of answers.entries()) {
      if (fields(answer, ["input","output"]).input !== report.queries[index]) throw new Error("Field measurements must match the requested inputs in order.");
    }
    task.observations = [...task.observations as unknown[], ...answers];
    report = fitFieldMap(task);
    history.push(entry);
    seal = receipt();
  }
  return { task, report, seal };
}

function materialize(task: Buffer, history: unknown[], checks?: Buffer) {
  const state = plan(task,history);
  const common = {"task.json":task, "history.json":encode(history)};
  if (!checks) return { files: {...common,"report.json":encode(state.report),"receipt.json":state.seal},
    report:state.report, receiptSha256:sha(state.seal) };
  const report = auditFieldMap(state.task, parse(checks,"field audit checks"));
  const raw = encode(report);
  const seal = encode({schemaVersion:1,method:auditMethod,planSha256:sha(state.seal),checksSha256:sha(checks),reportSha256:sha(raw)});
  return {files:{...common,"checks.json":checks,"report.json":raw,"receipt.json":seal},report,receiptSha256:sha(seal),
    model:{inputs:state.task.inputs as string[],outputs:state.report.outputs.map(row=>row.output),
      rules:state.report.outputs.map(row=>row.rule!),spent:state.report.spent}};
}

async function publish(workspace: string, result: ReturnType<typeof materialize>) {
  const runDirectory = await writeLocalArchive(workspace, "field-map", result.files);
  return { runDirectory, receiptSha256: result.receiptSha256, report: result.report };
}

async function verified(directory: string, checksum: string, prefix = "") {
  digest(checksum);
  const read = (name: string, limit: number) => readBounded(join(directory,prefix + name),limit);
  const [seal,task,historyRaw,reportRaw] = await Promise.all([read("receipt.json",4096),read("task.json",inputLimit),
    read("history.json",inputLimit),read("report.json",reportLimit)]);
  if (sha(seal) !== checksum) throw new Error("Field mapping receipt digest differs.");
  const receipt = parse(seal,"field mapping receipt") as {method?:string} | null;
  if (!receipt || (receipt.method !== planMethod && receipt.method !== auditMethod)) throw new Error("Unknown field mapping receipt.");
  const history = list(parse(historyRaw,"field mapping history"),0,16,"field mapping batches");
  const checks = receipt.method === auditMethod ? await read("checks.json",inputLimit) : undefined;
  const result = materialize(task,history,checks);
  if (result.receiptSha256 !== checksum || !reportRaw.equals(Buffer.from(result.files["report.json"])) ||
      !historyRaw.equals(Buffer.from(result.files["history.json"]))) throw new Error("Field mapping replay differs from archived evidence.");
  return { result, history, task, isAudit:!!checks };
}

export async function startFieldMap(workspace: string, specPath: string) {
  return publish(workspace,materialize(await readBounded(specPath,inputLimit),[]));
}

export async function extendFieldMap(workspace: string, dir: string, checksum: string, packetPath: string, audit: boolean) {
  const saved = await verified(dir,checksum);
  if (saved.isAudit) throw new Error("Choose a field mapping plan for additional observations or audit.");
  const packet = await readBounded(packetPath,inputLimit);
  if (audit) return publish(workspace,materialize(saved.task,saved.history,packet));
  const next = fields(parse(packet,"field observations"),["schemaVersion","targetSha256","observations"]);
  if (next.schemaVersion !== 1 || next.targetSha256 !== saved.result.report.targetSha256) throw new Error("Field observation target identity differs.");
  return publish(workspace,materialize(saved.task,[...saved.history,{planSha256:checksum,observations:next.observations}]));
}

export async function replayFieldMap(directory: string, checksum: string) {
  const {result} = await verified(directory,checksum);
  return {runDirectory:directory,receiptSha256:checksum,report:result.report};
}

export async function readConfirmedFieldMap(directory: string, checksum: string, prefix = "") {
  const {result} = await verified(directory,checksum,prefix);
  if (!result.model || !("checked" in result.report) || result.report.status !== "confirmed-on-checks") {
    throw new Error("A confirmed field mapping audit is required.");
  }
  return {...result.model, target:result.report.targetSha256, checked:result.report.checked, files:result.files};
}
