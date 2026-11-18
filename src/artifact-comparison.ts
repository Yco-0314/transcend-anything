import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { nativeSectionsEvidenceLimit, readArtifactCapture } from "./artifact-capture.ts";
import { readBounded } from "./local-archive.ts";

const version = 1;
const capability = "inspect-native-sections";
const claimsLimit = 64 * 1024;
const reportLimit = 1024 * 1024;
const projectionLimit = nativeSectionsEvidenceLimit;
const sectionName = /^\.[A-Za-z0-9._$-]{1,127}$/;
const claimId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");

interface Claim {
  id: string;
  section: string;
  sizeBytes: number;
}

interface Section {
  name: string;
  sizeBytes: number | null;
  byteOffset: number | null;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeClaims(raw: Buffer): Claim[] {
  const spec: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!object(spec) || spec.version !== version || Object.keys(spec).length !== 2
    || !Array.isArray(spec.claims) || spec.claims.length < 1 || spec.claims.length > 256) {
    throw new Error("Expected a version 1 Artifact comparison claim specification with 1 to 256 claims.");
  }
  const ids = new Set<string>();
  return spec.claims.map((claim: unknown) => {
    if (!object(claim) || Object.keys(claim).length !== 3 || typeof claim.id !== "string"
      || !claimId.test(claim.id) || ids.has(claim.id) || typeof claim.section !== "string"
      || !sectionName.test(claim.section) || typeof claim.sizeBytes !== "number"
      || !Number.isSafeInteger(claim.sizeBytes) || claim.sizeBytes < 0) {
      throw new Error("Each Artifact comparison claim needs a unique id, a section name, and a nonnegative sizeBytes integer.");
    }
    ids.add(claim.id);
    return { id: claim.id, section: claim.section, sizeBytes: claim.sizeBytes };
  });
}

function inspectSectionTable(result: unknown) {
  const sections: Section[] = [];
  if (!object(result) || !Array.isArray(result.sections) || result.status !== "observed") {
    return { coverage: "incomplete", sections } as const;
  }
  for (const section of result.sections) {
    if (!object(section) || typeof section.name !== "string" || !sectionName.test(section.name)) continue;
    const sizeBytes = typeof section.sizeBytes === "number" && Number.isSafeInteger(section.sizeBytes) && section.sizeBytes >= 0
      ? section.sizeBytes : null;
    sections.push({ name: section.name, sizeBytes,
      byteOffset: typeof section.byteOffset === "number" && Number.isSafeInteger(section.byteOffset) && section.fileBacked && section.validFileRange ? section.byteOffset : null });
  }
  return { coverage: "observed", sections } as const;
}

function score(claims: Claim[], sections: Section[], bytes: number) {
  const byName = new Map<string, Section | null>();
  for (const section of sections) byName.set(section.name, byName.has(section.name) ? null : section);
  const outcomes = claims.map(({ id, section, sizeBytes }) => {
    const row = byName.get(section);
    if (!row || row.sizeBytes === null) return { id, outcome: "unknown" } as const;
    return {
      id,
      outcome: row.sizeBytes === sizeBytes ? "supported" : "contradicted",
      observedSizeBytes: row.sizeBytes,
      byteOffset: row.byteOffset,
    } as const;
  });
  const counts = { supported: 0, contradicted: 0, unknown: 0 };
  for (const { outcome } of outcomes) counts[outcome]++;
  return { bytes, counts, claims: outcomes };
}

async function evaluateArchive(directory: string, rawClaims: Buffer, claims: Claim[]) {
  const input = join(directory, "capture");
  if (!(await lstat(input)).isDirectory()) throw new Error("Artifact comparison capture must be a real directory.");
  const { capture, evidence } = await readArtifactCapture(input);
  if (capture.schemaVersion !== 1 || capture.capability !== capability) {
    throw new Error(`Artifact comparison expects a sealed ${capability} capture.`);
  }

  const observed = inspectSectionTable(evidence.observation);
  const projection = {
    version,
    evidenceId: capture.evidenceId,
    scope: "sealed-ta-section-observations",
    ...observed,
  };
  const projectionBytes = json(projection);
  const projected: typeof projection = JSON.parse(projectionBytes.toString("utf8"));
  const report = {
    version,
    capture: {
      capability,
      provider: capture.provider,
      evidenceId: capture.evidenceId,
      evidenceSha256: capture.evidenceSha256,
      artifactSha256: capture.artifact.sha256,
    },
    claimsSha256: digest(rawClaims),
    scope: projection.scope,
    coverage: observed.coverage,
    arms: {
      raw: score(claims, observed.sections, capture.evidenceBytes),
      taProjection: score(claims, projected.sections, projectionBytes.length),
    },
  };
  return { report, projectionBytes };
}

/** Compare a full retained Artifact record with a compact, line-referenced TA packet for the same claims. */
export async function compareArtifactCapture(workspace: string, captureDirectory: string, claimSpecPath: string) {
  const [root, source, rawClaims] = await Promise.all([
    realpath(workspace), realpath(captureDirectory), readBounded(claimSpecPath, claimsLimit),
  ]);
  const claims = decodeClaims(rawClaims);
  const runs = join(root, "runs");
  await mkdir(runs, { recursive: true });
  if (!(await lstat(runs)).isDirectory()) throw new Error("Artifact comparison runs must be a real directory.");
  const pending = await mkdtemp(join(runs, ".artifact-comparison-"));
  try {
    const archive = join(pending, "capture");
    await mkdir(archive);
    for (const [name, limit] of [
      ["capture.json", claimsLimit], ["capture.sha256", 65], ["evidence.json", nativeSectionsEvidenceLimit],
    ] as const) {
      const bytes = await readBounded(join(source, name), limit);
      await writeFile(join(archive, name), bytes, { flag: "wx", mode: 0o600 });
    }
    const { report, projectionBytes } = await evaluateArchive(pending, rawClaims, claims);
    await Promise.all([
      writeFile(join(pending, "claims.json"), rawClaims, { flag: "wx", mode: 0o600 }),
      writeFile(join(pending, "projection.json"), projectionBytes, { flag: "wx", mode: 0o600 }),
      writeFile(join(pending, "report.json"), json(report), { flag: "wx", mode: 0o600 }),
    ]);
    const runDirectory = join(runs, basename(pending).slice(1));
    await rename(pending, runDirectory);
    return { runDirectory, report };
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

/** Rederive both arms and compare the archived output bytes without opening the original artifact. */
export async function replayArtifactComparison(directory: string) {
  const runDirectory = await realpath(directory);
  const [rawClaims, archivedProjection, archivedReport] = await Promise.all([
    readBounded(join(runDirectory, "claims.json"), claimsLimit),
    readBounded(join(runDirectory, "projection.json"), projectionLimit),
    readBounded(join(runDirectory, "report.json"), reportLimit),
  ]);
  const { report, projectionBytes } = await evaluateArchive(runDirectory, rawClaims, decodeClaims(rawClaims));
  if (!archivedProjection.equals(projectionBytes)) throw new Error("Artifact comparison projection does not replay from raw Evidence.");
  if (!archivedReport.equals(json(report))) throw new Error("Artifact comparison report does not replay from raw Evidence and claims.");
  return { runDirectory, report };
}
