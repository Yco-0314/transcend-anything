import { dirname, join, resolve } from "node:path";
import { readConfirmedFieldMap } from "./field-map-archive.ts";
import { findSeparatingMarker } from "./field-map-marker.ts";
import { fieldMapPredictor, fitFieldMap } from "./field-map.ts";
import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { digest, distinct, fields, label, limits, list, parse } from "./probe-input.ts";

const originalMethod = "field-map-catalog@1", currentMethod = "field-map-catalog@2";
const maxParents = 32, sourceBudget = 32 << 20;
type Source = { receiptSha256: string; directory: string; prefix: string };
type Model = Pick<Awaited<ReturnType<typeof readConfirmedFieldMap>>, "rules"> & {id: string};

function inputVectors(inputs: string[], outputs: string[]) {
  // These signatures distinguish every pair of distinct signed-copy/constant rules.
  const separating = fitFieldMap({schemaVersion:1, targetSha256:"0".repeat(64),
    inputs, outputs, budget:16, observations:[]}).queries;
  const vectors = new Set(separating);
  for (let sample = 0; sample < 128; sample++) {
    const bytes = Buffer.from(sha(encode([originalMethod,inputs.length,sample])), "hex");
    const bits = Array.from(bytes, byte => byte.toString(2).padStart(8,"0")).join("");
    vectors.add(bits.slice(0,inputs.length));
  }
  return [...vectors];
}

function manifest(bytes: Buffer) {
  const spec = fields(parse(bytes,"field audit manifest"),["schemaVersion","audits"]);
  if (spec.schemaVersion !== 1) throw new Error("Unsupported field audit manifest version.");
  return list(spec.audits,1,maxParents,"field audits");
}

async function derive(sources: Source[], method: string) {
  distinct(sources.map(row=>row.receiptSha256),"audit receipt");
  const files: Record<string, Buffer | string> = {};
  const modelsById = new Map<string,Model>();
  const targetModels = new Map<string,string>();
  let schema: {inputs:string[]; outputs:string[]} | undefined;
  let bytesUsed = 0;
  const lineage = [];
  for (const [at, source] of sources.entries()) {
    const parent = await readConfirmedFieldMap(source.directory,source.receiptSha256,source.prefix);
    const nextSchema = {inputs:parent.inputs, outputs:parent.outputs};
    if (schema && encode(nextSchema) !== encode(schema)) throw new Error("Ordered field schemas differ between audits.");
    schema = nextSchema;
    const id = sha(encode({...schema,rules:parent.rules}));
    const prior = targetModels.get(parent.target);
    if (prior && prior !== id) throw new Error("Confirmed models conflict for the same field mapping target.");
    targetModels.set(parent.target,id);
    modelsById.set(id,{id,rules:parent.rules});
    lineage.push({receiptSha256:source.receiptSha256, targetSha256:parent.target, modelId:id,
      acquisitionQueries:parent.spent, independentChecks:parent.checked});
    for (const [name,content] of Object.entries(parent.files)) {
      bytesUsed += Buffer.byteLength(content);
      if (bytesUsed > sourceBudget) throw new Error("Field catalog source byte budget exceeded.");
      files["parent-" + at + "-" + name] = content;
    }
  }
  const {inputs,outputs} = schema!;
  const models = [...modelsById.keys()].sort().map(id=>modelsById.get(id)!);
  const predictors = models.map(model => fieldMapPredictor(inputs,model.rules));
  const probe = (id: string) => ({id,cost:1,outcomes:predictors.map(predict=>predict(id))});
  const probes = inputVectors(inputs,outputs).map(probe);
  let singleProbe: ReturnType<typeof findSeparatingMarker> | undefined;
  if (method === currentMethod) {
    const existing = models.length > 1 && probes.find(p=>new Set(p.outcomes).size === models.length);
    singleProbe = existing ? {status:"found",input:existing.id,equationChecks:0}
      : findSeparatingMarker(inputs,models.map(model=>model.rules));
    if (!existing && singleProbe.input !== null) {
      const synthesized = probe(singleProbe.input);
      if (new Set(synthesized.outcomes).size !== models.length) throw new Error("Synthesized marker fails to separate the audited models.");
      probes.push(synthesized);
    }
  }
  files["catalog.json"] = encode({schemaVersion:1,candidates:models.map(m=>m.id),probes});
  files["models.json"] = encode({schemaVersion:1,inputs,outputs,models});
  files["sources.json"] = encode({schemaVersion:1,audits:sources.map(s=>s.receiptSha256)});
  const report = {modelCount:models.length,sourceCount:sources.length,probeCount:probes.length,lineage,
    ...(singleProbe ? {singleProbe} : {})};
  files["report.json"] = encode(report);
  files["receipt.json"] = encode({schemaVersion:1, method,sourcesSha256:sha(files["sources.json"]),
    catalogSha256:sha(files["catalog.json"]),modelsSha256:sha(files["models.json"]),reportSha256:sha(files["report.json"])});
  return {files,receiptSha256:sha(files["receipt.json"]),report};
}

export async function buildFieldCatalog(workspace: string, path: string, synthesizeMarker: boolean) {
  const sources = manifest(await readBounded(path,1 << 20)).map(value=>{
    const row = fields(value,["directory","receiptSha256"]);
    return {receiptSha256:digest(row.receiptSha256),directory:resolve(dirname(path),label(row.directory,"audit path",4096)),prefix:""};
  }).sort((a,b)=>a.receiptSha256 < b.receiptSha256 ? -1 : a.receiptSha256 > b.receiptSha256 ? 1 : 0);
  const {files,receiptSha256,report} = await derive(sources,synthesizeMarker ? currentMethod : originalMethod);
  const runDirectory = await writeLocalArchive(workspace,"field-map-catalog",files);
  return {runDirectory,receiptSha256,report};
}

export async function replayFieldCatalog(directory: string, checksum: string) {
  const seal = await readBounded(join(directory,"receipt.json"),limits.receipt);
  if (sha(seal) !== digest(checksum)) throw new Error("Field catalog receipt digest differs.");
  const receipt = fields(parse(seal,"field catalog receipt"),["schemaVersion","method","sourcesSha256","catalogSha256","modelsSha256","reportSha256"]);
  if (receipt.schemaVersion !== 1 || (receipt.method !== originalMethod && receipt.method !== currentMethod)) {
    throw new Error("Unsupported field catalog method.");
  }
  const raw = await readBounded(join(directory,"sources.json"),1 << 20);
  const sources = manifest(raw).map((value,at)=>({receiptSha256:digest(value),directory,prefix:"parent-" + at + "-"}));
  const {files,receiptSha256,report} = await derive(sources,receipt.method);
  if (receiptSha256 !== checksum || !raw.equals(Buffer.from(files["sources.json"]))) throw new Error("Field catalog replay differs.");
  for (const name of ["catalog.json","models.json","report.json"]) {
    const bytes = await readBounded(join(directory,name),limits.catalog);
    if (!bytes.equals(Buffer.from(files[name]))) throw new Error("Archived " + name + " differs.");
  }
  return {runDirectory:directory,receiptSha256,report};
}
