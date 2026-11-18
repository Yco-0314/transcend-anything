import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { digest, fields, label, limits, parse } from "./probe-input.ts";
import { extendAuditedBehavior } from "./probe-catalog-repair.ts";
import { openRefutedProbeAudit } from "./probe-session.ts";

async function build(directory: string, auditSha256: string, candidate: string, embedded: boolean) {
  const audit = await openRefutedProbeAudit(directory, auditSha256, embedded);
  const {report:outcome, expandedCatalog} = extendAuditedBehavior(audit.meta, audit.references, candidate, audit.observations);
  const report = {...outcome, caseId:audit.report.caseId, source:audit.report.source, auditSha256,
    planSha256:audit.report.planSha256, refutedCandidate:audit.report.candidate};
  const reportBytes = Buffer.from(encode(report));
  const receipt = Buffer.from(encode({schemaVersion:1, method:"probe-catalog-extend@1", candidate, auditSha256,
    expandedCatalogSha256:outcome.expandedCatalogSha256, reportSha256:sha(reportBytes)}));
  return {report, reportBytes, receipt, expandedCatalog, auditFiles:audit.files};
}

export async function extendProbeCatalog(workspace: string, directory: string, auditSha256: string, candidate: string) {
  const result = await build(directory, auditSha256, label(candidate, "new candidate"), false);
  const runDirectory = await writeLocalArchive(workspace, "probe-catalog", {...result.auditFiles,
    ...(result.expandedCatalog ? {"expanded-catalog.json":result.expandedCatalog} : {}),
    "report.json":result.reportBytes, "receipt.json":result.receipt});
  return {runDirectory, receiptSha256:sha(result.receipt), report:result.report};
}

export async function replayCatalogExtension(directory: string, checksum: string) {
  digest(checksum);
  const runDirectory = await realpath(directory);
  const read = (name: string, limit: number) => readBounded(join(runDirectory, name), limit);
  const receipt = await read("receipt.json", limits.receipt);
  if (sha(receipt) !== checksum) throw new Error("Catalog extension receipt SHA-256 differs.");
  const saved = fields(parse(receipt, "catalog extension receipt"), ["schemaVersion","method","candidate","auditSha256","expandedCatalogSha256","reportSha256"]);
  if (saved.schemaVersion !== 1 || saved.method !== "probe-catalog-extend@1") throw new Error("Unsupported catalog extension receipt.");
  const result = await build(runDirectory, digest(saved.auditSha256), label(saved.candidate, "new candidate"), true);
  if (!receipt.equals(result.receipt) || !result.reportBytes.equals(await read("report.json",limits.report))) {
    throw new Error("Catalog extension replay differs.");
  }
  if (result.expandedCatalog && !result.expandedCatalog.equals(await read("expanded-catalog.json",limits.catalog))) {
    throw new Error("Expanded catalog differs from its archived audit.");
  }
  return {runDirectory, receiptSha256:checksum, report:result.report};
}
