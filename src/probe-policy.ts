import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { catalogOf, confirmedCounts, digest, emptyHistory, historyOf, limits } from "./probe-input.ts";
import { optimalProbePolicy, sparseProbePolicy, type PolicyNode } from "./probe-optimal.ts";
import { encodePolicyWitness, policyReceipt, type PolicyMethod } from "./probe-policy-origin.ts";
import { planProbe, type ProbeCatalog } from "./probe-planner.ts";

export type PolicyRevision = 1 | 2;

function solve(catalog: ProbeCatalog, counts: number[], revision: PolicyRevision) {
  return revision === 1 ? optimalProbePolicy(catalog, counts) : sparseProbePolicy(catalog, counts);
}

type Cursor = {
  node: PolicyNode;
  worstCost: number;
  mass: bigint;
  weightedCost: bigint;
  branches: Map<string, Cursor>;
};

function indexTree(node: PolicyNode, weights: Map<string, bigint>): Cursor {
  const branches = new Map<string, Cursor>();
  if (node.kind === "leaf") {
    const mass = node.candidates.reduce((sum, id) => sum + weights.get(id)!, 0n);
    return { node, worstCost: 0, mass, weightedCost: 0n, branches };
  }
  let mass = 0n, worstChild = 0, childrenCost = 0n;
  for (const branch of node.branches) {
    const child = indexTree(branch.node, weights);
    branches.set(branch.outcome, child);
    mass += child.mass;
    worstChild = Math.max(worstChild, child.worstCost);
    childrenCost += child.weightedCost;
  }
  return { node, worstCost: node.cost + worstChild, mass, weightedCost: childrenCost + mass * BigInt(node.cost), branches };
}

export function planGuaranteed(catalog: ProbeCatalog, observations: {probe:string;outcome:string}[],
    counts: number[], budget: number, revision: PolicyRevision, parentBranch?: Cursor) {
  const ordinary = planProbe(catalog, observations, counts, "first", budget);
  if (ordinary.status === "contradiction" || ordinary.status === "identified" || ordinary.status === "equivalent-on-catalog") {
    const guarantee = { worstCost: ordinary.status === "contradiction" ? null : 0, reason: null };
    return { plan: { ...ordinary, guarantee }, cursor: null };
  }
  const possible = new Set(ordinary.candidates);
  const indices = catalog.candidates.map((_, i) => i).filter(i => possible.has(catalog.candidates[i]));
  const prior = indices.map(i => counts[i]);
  let cursor = parentBranch ?? null;
  let nextNode: PolicyNode;
  let guarantee: { worstCost: number | null; reason: string | null; expectedCost: {numerator:string;denominator:string} | null;
    work: {states:number;partitionChecks:number}; source?: string };

  if (parentBranch) {
    nextNode = parentBranch.node;
    guarantee = { worstCost: parentBranch.worstCost, reason: null,
      expectedCost: { numerator: String(parentBranch.weightedCost), denominator: String(parentBranch.mass) },
      work: { states: 0, partitionChecks: 0 }, source: "parent-policy" };
  } else {
    const subset = { candidates: ordinary.candidates,
      probes: catalog.probes.map(p => ({ ...p, outcomes: indices.map(i => p.outcomes[i]) })) };
    const policy = solve(subset, prior, revision);
    guarantee = { worstCost: policy.worstCost, reason: policy.reason, expectedCost: policy.expectedCost, work: policy.work,
      ...(revision === 2 ? { source: "exact-search" } : {}) };
    if (policy.status !== "proven") return { plan: { ...ordinary, status: "planning-limit", next: null, guarantee }, cursor: null };
    nextNode = policy.tree;
    if (revision === 2 && policy.worstCost <= ordinary.remaining) {
      const weights = new Map(ordinary.candidates.map((id, i) => [id, BigInt(prior[i]) + 1n]));
      cursor = indexTree(nextNode, weights);
    }
  }
  if (guarantee.worstCost > ordinary.remaining) {
    return { plan: { ...ordinary, status: "insufficient-guaranteed-budget", next: null, guarantee }, cursor: null };
  }
  if (nextNode.kind !== "probe") throw new Error("Exact policy unexpectedly collapsed distinguishable candidates.");
  const id = nextNode.nextProbe;
  const row = catalog.probes.find(p => p.id === id)!;
  const probe = { ...row, outcomes: indices.map(i => row.outcomes[i]) };
  const describe = planProbe({ candidates: ordinary.candidates, probes: [probe] }, [], prior, "learned", ordinary.remaining);
  if (!describe.next) throw new Error("Exact policy root does not distinguish eligible candidates.");
  return { plan: { ...ordinary, status: "probe", next: describe.next, guarantee,
    predictionComparisons: ordinary.predictionComparisons + describe.predictionComparisons }, cursor };
}

function fitTree(catalog: ProbeCatalog, counts: number[]) {
  const behaviorClasses: string[][] = [];
  const work = {nodes:0, predictionComparisons:0};
  function visit(indices: number[]): PolicyNode {
    work.nodes++;
    const candidates = indices.map(i => catalog.candidates[i]);
    if (indices.length > 1) {
      const probes = catalog.probes.map(p => ({...p, outcomes:indices.map(i => p.outcomes[i])}));
      const plan = planProbe({candidates, probes}, [], indices.map(i => counts[i]), "learned", Number.MAX_SAFE_INTEGER);
      work.predictionComparisons += plan.predictionComparisons;
      if (plan.next) {
        const probe = probes.find(p => p.id === plan.next!.probe)!;
        const groups = new Map<string, number[]>();
        indices.forEach((id, i) => {
          const outcome = probe.outcomes[i];
          const group = groups.get(outcome);
          if (group) group.push(id);
          else groups.set(outcome, [id]);
        });
        return {kind:"probe", nextProbe:probe.id, cost:probe.cost,
          branches:Array.from(groups, ([outcome, group]) => ({outcome, node:visit(group)}))};
      }
    }
    behaviorClasses.push(candidates);
    return {kind:"leaf", candidates};
  }
  const tree = visit(catalog.candidates.map((_,i) => i));
  const weights = new Map(catalog.candidates.map((id,i) => [id, BigInt(counts[i]) + 1n]));
  const total = indexTree(tree, weights);
  return {status:"fitted" as const, criterion:"weighted-one-step-elimination-per-cost", behaviorClasses,
    worstCost:total.worstCost, expectedCost:{numerator:String(total.weightedCost),denominator:String(total.mass)}, work, tree};
}

function build(meta: ReturnType<typeof catalogOf>, prior: Buffer, method: PolicyMethod) {
  const history = historyOf(prior,meta);
  const counts = confirmedCounts(meta.catalog.candidates, history);
  const policy = method === "probe-policy-fit@1" ? fitTree(meta.catalog, counts)
    : solve(meta.catalog, counts, method === "probe-policy@1" ? 1 : 2);
  const report = {schemaVersion:1,scopeSha256:meta.scopeSha256,catalogSha256:meta.catalogSha256,
    historicalCases:history.cases.length,...policy};
  const bytes = Buffer.from(encode(report));
  const witness = method !== "probe-policy@1" && policy.tree
    ? encodePolicyWitness(meta.catalogSha256,policy.tree) : null;
  const receipt = Buffer.from(encode({schemaVersion:1,method,catalogSha256:meta.catalogSha256,
    priorSha256:sha(prior),reportSha256:sha(bytes), ...(witness ? {witnessSha256:sha(witness)} : {})}));
  return {report,bytes,witness,receipt,receiptSha256:sha(receipt)};
}

export async function generateProbePolicy(workspace: string,catalogPath: string,historyPath?: string, strategy: "exact" | "fit" = "exact") {
  const catalog = await readBounded(catalogPath,limits.catalog);
  const meta = catalogOf(catalog);
  const prior = historyPath ? await readBounded(historyPath,limits.history) : emptyHistory(meta.scopeSha256);
  const out = build(meta,prior,strategy === "fit" ? "probe-policy-fit@1" : "probe-policy@2");
  const runDirectory = await writeLocalArchive(workspace,"probe-policy",{"catalog.json":catalog,"prior.json":prior,
    "report.json":out.bytes,"receipt.json":out.receipt,...(out.witness ? {"witness.json":out.witness} : {})});
  return {runDirectory,receiptSha256:out.receiptSha256,report:out.report};
}

export async function openGeneratedPolicy(path: string, checksum: string) {
  digest(checksum);
  const runDirectory = await realpath(path);
  const receipt = await readBounded(join(runDirectory,"receipt.json"),limits.receipt);
  if (sha(receipt) !== checksum) throw new Error("Probe policy receipt SHA-256 differs.");
  const source = policyReceipt(receipt);
  const [catalog, prior] = await Promise.all([readBounded(join(runDirectory,"catalog.json"),limits.catalog),
    readBounded(join(runDirectory,"prior.json"),limits.history)]);
  const meta = catalogOf(catalog);
  if (source.catalogSha256 !== meta.catalogSha256 || source.priorSha256 !== sha(prior)) {
    throw new Error("Probe policy inputs differ from replay.");
  }
  const out = build(meta,prior,source.method);
  const [reportBytes, storedWitness] = await Promise.all([
    readBounded(join(runDirectory,"report.json"),out.bytes.length),
    out.witness ? readBounded(join(runDirectory,"witness.json"),out.witness.length) : null,
  ]);
  if (!out.receipt.equals(receipt) || !out.bytes.equals(reportBytes)) throw new Error("Probe policy replay differs.");
  if (out.witness && !out.witness.equals(storedWitness!)) throw new Error("Probe policy witness differs from replay.");
  // Version 1 bound the complete tree in its report, before the separate witness file existed.
  const witness = storedWitness ?? (out.report.tree ? encodePolicyWitness(meta.catalogSha256,out.report.tree) : null);
  return {runDirectory,catalog,prior,receipt,reportBytes,witness,report:out.report};
}

export async function replayProbePolicy(path: string,checksum: string) {
  const {runDirectory,report} = await openGeneratedPolicy(path,checksum);
  return {runDirectory,receiptSha256:checksum,report};
}
