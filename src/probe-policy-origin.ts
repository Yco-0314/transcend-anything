import { digestImprovement as sha } from "./improvement-store.ts";
import { catalogOf, digest, fields, historyOf, parse } from "./probe-input.ts";

export type PolicyMethod = "probe-policy@1" | "probe-policy@2" | "probe-policy-fit@1";

export function encodePolicyWitness(catalogSha256: string, tree: unknown) {
  return Buffer.from(JSON.stringify({schemaVersion:1, catalogSha256, tree}) + "\n");
}

export function policyReceipt(bytes: Buffer) {
  const r = fields(parse(bytes, "policy origin receipt"), ["schemaVersion","method","catalogSha256","priorSha256","reportSha256"],
    ["witnessSha256"]);
  const method = r.method;
  if (r.schemaVersion !== 1 || (method !== "probe-policy@1" && method !== "probe-policy@2" && method !== "probe-policy-fit@1")) {
    throw new Error("Unsupported probe policy receipt.");
  }
  if (method === "probe-policy@1" && Object.hasOwn(r,"witnessSha256")) throw new Error("Legacy policy origin cannot bind a witness file.");
  return {method:method as PolicyMethod,catalogSha256:digest(r.catalogSha256),priorSha256:digest(r.priorSha256),
    reportSha256:digest(r.reportSha256),witnessSha256:Object.hasOwn(r,"witnessSha256") ? digest(r.witnessSha256) : null};
}

/** Validate portable evidence from an already replayed producer using the original receipt
 * digest. Checking the behavior and cost of the tree is the witness verifier's separate job. */
export function validatePolicyOrigin(meta: ReturnType<typeof catalogOf>, prior: Buffer, witness: Buffer,
    bytes: {receipt:Buffer;report:Buffer}, expectedSha: string) {
  if (sha(bytes.receipt) !== digest(expectedSha)) throw new Error("Policy origin receipt SHA-256 differs.");
  const source = policyReceipt(bytes.receipt);
  if (source.catalogSha256 !== meta.catalogSha256 || source.priorSha256 !== sha(prior) || source.reportSha256 !== sha(bytes.report)) {
    throw new Error("Policy origin catalog, prior, or report differs from its receipt.");
  }
  if (source.method !== "probe-policy@1" && source.witnessSha256 !== sha(witness)) {
    throw new Error("Policy origin witness differs from its receipt.");
  }
  const fit = source.method === "probe-policy-fit@1";
  const common = ["schemaVersion","scopeSha256","catalogSha256","historicalCases","status","behaviorClasses","worstCost","expectedCost","work","tree"];
  const report = fields(parse(bytes.report, "policy origin report"), [...common, ...(fit ? ["criterion"] : ["secondaryCriterion","limits","reason"])]);
  if (report.schemaVersion !== 1 || report.catalogSha256 !== meta.catalogSha256 || report.scopeSha256 !== meta.scopeSha256
      || report.historicalCases !== historyOf(prior,meta).cases.length) throw new Error("Policy origin report and original prior differ.");
  if (report.status !== (fit ? "fitted" : "proven") || !report.tree || typeof report.tree !== "object"
      || Array.isArray(report.tree) || !witness.equals(encodePolicyWitness(meta.catalogSha256, report.tree))) {
    throw new Error("Policy origin report lacks the presented witness tree.");
  }
  return {method:source.method, receiptSha256:expectedSha};
}
