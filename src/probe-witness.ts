import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { catalogOf, confirmedCounts, digest, emptyHistory, fields, historyOf, label, limits, list, parse } from "./probe-input.ts";
import type { PolicyNode } from "./probe-optimal.ts";
import { openGeneratedPolicy } from "./probe-policy.ts";
import { validatePolicyOrigin } from "./probe-policy-origin.ts";

type Catalog = ReturnType<typeof catalogOf>;
type Producer = {receipt: Buffer; report: Buffer};

export function producerFiles(producer?: Producer) {
  return producer ? {"producer-receipt.json":producer.receipt, "producer-report.json":producer.report} : {};
}

function verify(meta: Catalog, witnessBytes: Buffer, priorBytes: Buffer, producerSha256?: string) {
  const witness = fields(parse(witnessBytes, "policy witness"), ["schemaVersion", "catalogSha256", "tree"]);
  if (witness.schemaVersion !== 1 || digest(witness.catalogSha256) !== meta.catalogSha256) {
    throw new Error("Policy witness belongs to a different catalog or version.");
  }
  const { candidates, probes } = meta.catalog;
  const byId = new Map(probes.map(p => [p.id, p]));
  const prior = historyOf(priorBytes, meta);
  const counts = confirmedCounts(candidates, prior);
  const costs: number[] = Array(candidates.length);
  let nodes = 0, leaves = 0;

  function visit(raw: unknown, live: number[], depth: number, spent: number): PolicyNode {
    if (++nodes > 4096 || depth > 128) throw new Error("Policy witness exceeds the node or depth limit.");
    if (raw && typeof raw === "object" && "kind" in raw && raw.kind === "leaf") {
      const leaf = fields(raw, ["kind", "candidates"]);
      const ids = list(leaf.candidates, 1, candidates.length, "witness leaf").map(id => label(id, "candidate"));
      const named = new Set(ids);
      if (ids.length !== live.length || live.some(i => !named.has(candidates[i]))) {
        throw new Error("Policy witness leaf does not name exactly the candidates that reach it.");
      }
      for (const i of live) {
        if (i !== live[0] && probes.some(p => p.outcomes[i] !== p.outcomes[live[0]])) {
          throw new Error("Policy witness stops while another probe can still distinguish its candidates.");
        }
        costs[i] = spent;
      }
      leaves++;
      return {kind:"leaf", candidates:ids};
    }

    const node = fields(raw, ["kind", "nextProbe", "cost", "branches"]);
    const probe = byId.get(label(node.nextProbe, "witness probe"));
    if (node.kind !== "probe" || !probe || node.cost !== probe.cost) {
      throw new Error("Policy witness names an unknown probe or changes its cost.");
    }
    const groups = new Map<string, number[]>();
    for (const i of live) {
      const outcome = probe.outcomes[i];
      const group = groups.get(outcome);
      if (group) group.push(i);
      else groups.set(outcome, [i]);
    }
    const branches = list(node.branches, groups.size, groups.size, "witness branches");
    const checkedBranches = branches.map(value => {
      const branch = fields(value, ["outcome", "node"]);
      const outcome = label(branch.outcome, "witness outcome", 4096);
      const group = groups.get(outcome);
      if (!group) throw new Error("Policy witness includes an unreachable or repeated outcome.");
      groups.delete(outcome);
      return {outcome, node:visit(branch.node, group, depth + 1, spent + probe.cost)};
    });
    return {kind:"probe", nextProbe:probe.id, cost:probe.cost, branches:checkedBranches};
  }

  const tree = visit(witness.tree, candidates.map((_, i) => i), 0, 0);
  let totalMass = 0n, weightedCost = 0n;
  const candidateCosts = candidates.map((candidate, i) => {
    const mass = BigInt(counts[i] + 1);
    totalMass += mass;
    weightedCost += mass * BigInt(costs[i]);
    return { candidate, cost: costs[i] };
  });
  const lineage = producerSha256 ? {policyReceiptSha256:producerSha256} : {};
  const report = { schemaVersion: 1, status: "verified", catalogSha256: meta.catalogSha256, ...lineage,
    historicalCases: prior.cases.length, behaviorClasses: leaves, nodes, worstCost: Math.max(...costs),
    expectedCost: { numerator: String(weightedCost), denominator: String(totalMass) }, candidateCosts };
  const reportBytes = Buffer.from(encode(report));
  const receipt = Buffer.from(encode({ schemaVersion: 1, method: producerSha256 ? "probe-policy-check@2" : "probe-policy-check@1",
    catalogSha256: meta.catalogSha256, witnessSha256: sha(witnessBytes), priorSha256: sha(priorBytes), ...lineage,
    reportSha256: sha(reportBytes) }));
  return { report, reportBytes, receipt, tree };
}

export async function checkProbePolicy(workspace: string, catalogPath: string, witnessPath: string, historyPath?: string) {
  const [catalog, witness, history] = await Promise.all([readBounded(catalogPath, limits.catalog),
    readBounded(witnessPath, limits.catalog), historyPath ? readBounded(historyPath, limits.history) : undefined]);
  const meta = catalogOf(catalog);
  const prior = history ?? emptyHistory(meta.scopeSha256);
  return publishCheck(workspace, meta, catalog, witness, prior);
}

async function publishCheck(workspace: string, meta: Catalog, catalog: Buffer, witness: Buffer, prior: Buffer, producer?: Producer) {
  const result = verify(meta, witness, prior, producer ? sha(producer.receipt) : undefined);
  const runDirectory = await writeLocalArchive(workspace, "probe-policy-check", { "catalog.json": catalog,
    "witness.json": witness, "prior.json": prior, "report.json": result.reportBytes, "receipt.json": result.receipt,
    ...producerFiles(producer) });
  return { runDirectory, receiptSha256: sha(result.receipt), report: result.report };
}

export async function checkGeneratedPolicy(workspace: string, directory: string, checksum: string) {
  const source = await openGeneratedPolicy(directory, checksum);
  if (!source.witness) throw new Error("The policy run did not produce an executable tree.");
  return publishCheck(workspace, catalogOf(source.catalog), source.catalog, source.witness, source.prior,
    {receipt:source.receipt, report:source.reportBytes});
}

export async function readCheckedEvidence(directory: string, receiptName: string, checksum: string, meta: Catalog, prior: Buffer) {
  digest(checksum);
  const read = (name: string, limit: number) => readBounded(join(directory, name), limit);
  const [receipt, witness] = await Promise.all([read(receiptName, limits.receipt), read("witness.json", limits.catalog)]);
  if (sha(receipt) !== checksum) throw new Error("Policy check receipt SHA-256 differs.");
  const saved = fields(parse(receipt, "policy witness receipt"), ["schemaVersion", "method", "catalogSha256",
    "witnessSha256", "priorSha256", "reportSha256"],["policyReceiptSha256"]);
  if (meta.catalogSha256 !== saved.catalogSha256 || sha(witness) !== saved.witnessSha256 || sha(prior) !== saved.priorSha256) {
    throw new Error("Policy witness inputs differ from the receipt.");
  }
  let producer: Producer | undefined;
  let producerSha256: string | undefined;
  if (saved.method === "probe-policy-check@2") {
    producerSha256 = digest(saved.policyReceiptSha256);
    const [producerReceipt, producerReport] = await Promise.all([
      read("producer-receipt.json", limits.receipt), read("producer-report.json", limits.catalog)]);
    producer = {receipt:producerReceipt, report:producerReport};
    validatePolicyOrigin(meta, prior, witness, producer, producerSha256);
  }
  const result = verify(meta, witness, prior, producerSha256);
  if (!receipt.equals(result.receipt)) throw new Error("Policy check receipt differs from the verified witness.");
  return {tree:result.tree, witness, receipt, checksum, producer, producerSha256, report:result.report, reportBytes:result.reportBytes};
}

export async function openCheckedPolicy(directory: string, checksum: string) {
  digest(checksum);
  const runDirectory = await realpath(directory);
  const read = (name: string, limit: number) => readBounded(join(runDirectory, name), limit);
  const [catalog, prior, report] = await Promise.all([read("catalog.json", limits.catalog),
    read("prior.json", limits.history), read("report.json", limits.report)]);
  const meta = catalogOf(catalog);
  const check = await readCheckedEvidence(runDirectory, "receipt.json", checksum, meta, prior);
  if (!report.equals(check.reportBytes)) throw new Error("Policy witness replay differs.");
  return {runDirectory, meta, catalog, prior, check};
}

export async function replayCheckedPolicy(directory: string, checksum: string) {
  const {runDirectory, check} = await openCheckedPolicy(directory, checksum);
  return {runDirectory, receiptSha256:checksum, report:check.report};
}
