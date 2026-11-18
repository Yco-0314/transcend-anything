import { createHash } from "node:crypto";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { decodeReaEvidence, decodeTaEvidence } from "./analyze.ts";
import type { CaseResult } from "./evaluate.ts";
import type { Analysis } from "./types.ts";

export type ProjectionTrace = Record<"baseline" | "candidate", { provider: string; sha256: string }[]>;

interface Fixture {
  id: string;
  directory: string;
}

interface ArchivedCase extends Fixture {
  evidenceId: string;
  provider: string;
  baselineSha256: string;
  candidateSha256: string;
}

type TrialResults = Record<"baseline" | "candidate", CaseResult[]>;

interface TrialArchive {
  version: 1;
  evaluatorSha256: string;
  files: Record<string, string>;
  cases: ArchivedCase[];
}

const evidenceIdPattern = /^ev_[0-9a-f]{64}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const providerPattern = /^(?:ta-javascript@1|rea-agents@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)$/;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export function recordProjection(analysis: Analysis) {
  return { provider: analysis.provider, sha256: digest(JSON.stringify(analysis)) };
}

async function evaluatorIdentity(): Promise<string> {
  const extension = extname(fileURLToPath(import.meta.url));
  const modules = ["analyze", "javascript-source", "javascript-syntax", "javascript-collection-edits", "javascript-window-sites", "code-projectors", "evaluate"];
  const files = await Promise.all(modules.map(async (name) =>
    [name, digest(await readFile(new URL(`./${name}${extension}`, import.meta.url)))],
  ));
  return digest(JSON.stringify(files));
}

async function archiveFiles(root: string): Promise<Record<string, string>> {
  const paths = ["baseline-projector.ts", "candidate-projector.ts", "baseline.json", "candidate.json", "report.json"];
  for (const directory of ["evidence", "fixtures"]) {
    if (!(await lstat(join(root, directory))).isDirectory()) {
      throw new Error(`Archive directory is not a real directory: ${directory}.`);
    }
    const entries = await readdir(join(root, directory), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      const path = relative(root, join(entry.parentPath, entry.name)).split(sep).join("/");
      if (!entry.isDirectory()) paths.push(path);
    }
  }
  const files: Record<string, string> = Object.create(null);
  for (const path of paths.sort()) {
    const absolute = join(root, path);
    if (!(await lstat(absolute)).isFile()) throw new Error(`Archive path is not a regular file: ${path}.`);
    files[path] = digest(await readFile(absolute));
  }
  return files;
}

async function readFixtures(fixtureRoot: string): Promise<Fixture[]> {
  const fixtures = JSON.parse(await readFile(join(fixtureRoot, "cases.json"), "utf8")) as Fixture[];
  if (!Array.isArray(fixtures)) throw new Error("Archive case manifest must be a list.");
  for (const fixture of fixtures) {
    if (typeof fixture?.id !== "string" || typeof fixture.directory !== "string"
      || fixture.directory.includes("\\") || isAbsolute(fixture.directory)
      || fixture.directory.split("/").includes("..")) {
      throw new Error("Archive case manifest has an invalid fixture path or ID.");
    }
  }
  return fixtures;
}

function checkedCase(fixture: Fixture, report: TrialResults, index: number) {
  const baseline = report.baseline[index];
  const candidate = report.candidate[index];
  const evidenceId = baseline?.sourceEvidenceId;
  if (baseline?.id !== fixture.id || candidate?.id !== fixture.id || evidenceId === undefined
    || evidenceId !== candidate.sourceEvidenceId || !evidenceIdPattern.test(evidenceId)) {
    throw new Error(`Expected a common archived evidence ID for case ${fixture.id}.`);
  }
  return evidenceId;
}

function evidencePath(evidenceId: string): string {
  return `evidence/${evidenceId}.json`;
}

export async function sealTrialArchive(root: string, report: TrialResults, projections: ProjectionTrace) {
  const [fixtures, files, evaluatorSha256] = await Promise.all([
    readFixtures(join(root, "fixtures")), archiveFiles(root), evaluatorIdentity(),
  ]);
  const cases = fixtures.map((fixture, index): ArchivedCase => {
    const evidenceId = checkedCase(fixture, report, index);
    const { provider, sha256: baselineSha256 } = projections.baseline[index];
    const { provider: candidateProvider, sha256: candidateSha256 } = projections.candidate[index];
    if (!files[evidencePath(evidenceId)] || provider !== candidateProvider || !providerPattern.test(provider)) {
      throw new Error(`Cannot seal missing or inconsistent evidence for case ${fixture.id}.`);
    }
    return { id: fixture.id, directory: fixture.directory, evidenceId, provider, baselineSha256, candidateSha256 };
  });
  const archive: TrialArchive = { version: 1, evaluatorSha256, files, cases };
  await writeFile(join(root, "archive.json"), JSON.stringify(archive, null, 2) + "\n", { flag: "wx" });
}

export async function openTrialArchive(root: string, report: TrialResults) {
  let bytes: Buffer;
  try {
    bytes = await readFile(join(root, "archive.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("No sealed evidence archive is available for this run.", { cause: error });
    }
    throw error;
  }
  const archive = JSON.parse(bytes.toString("utf8")) as TrialArchive;
  if (archive?.version !== 1 || !Array.isArray(archive.cases) || !archive.files
    || typeof archive.files !== "object" || Array.isArray(archive.files)) {
    throw new Error("Invalid or unsupported sealed evidence archive.");
  }

  const fixtureRoot = join(root, "fixtures");
  const [files, evaluatorSha256] = await Promise.all([archiveFiles(root), evaluatorIdentity()]);
  if (archive.evaluatorSha256 !== evaluatorSha256) {
    throw new Error("Archived evaluator identity differs from this TA build.");
  }
  for (const path of new Set([...Object.keys(files), ...Object.keys(archive.files)])) {
    if (files[path] !== archive.files[path]) throw new Error(`Archive file does not match its digest: ${path}.`);
  }

  const fixtures = await readFixtures(fixtureRoot);
  const byDirectory = new Map<string, ArchivedCase>();
  if (archive.cases.length !== fixtures.length) throw new Error("Archived evidence does not match the case manifest.");
  for (const [index, fixture] of fixtures.entries()) {
    const entry = archive.cases[index];
    const evidenceId = checkedCase(fixture, report, index);
    if (entry?.id !== fixture.id || entry.directory !== fixture.directory || entry.evidenceId !== evidenceId
      || !files[evidencePath(evidenceId)] || !providerPattern.test(entry.provider)
      || !sha256Pattern.test(entry.baselineSha256) || !sha256Pattern.test(entry.candidateSha256)) {
      throw new Error(`Archived evidence does not match case ${fixture.id}.`);
    }
    const directory = resolve(fixtureRoot, fixture.directory);
    const prior = byDirectory.get(directory);
    if (prior && (prior.evidenceId !== evidenceId || prior.provider !== entry.provider)) {
      throw new Error(`Archived evidence is inconsistent for ${fixture.directory}.`);
    }
    byDirectory.set(directory, entry);
  }
  return {
    async observe(directory: string) {
      const entry = byDirectory.get(directory);
      if (entry === undefined) throw new Error("No sealed evidence for this fixture directory.");
      const path = evidencePath(entry.evidenceId);
      const raw = await readFile(join(root, path));
      if (digest(raw) !== files[path]) throw new Error(`Archive file does not match its digest: ${path}.`);
      const facts = entry.provider === "ta-javascript@1"
        ? await decodeTaEvidence(directory, raw.toString("utf8"))
        : await decodeReaEvidence(directory, raw.toString("utf8"), entry.provider);
      if (facts.sourceEvidenceId !== entry.evidenceId) throw new Error(`Archived evidence ID differs for case ${entry.id}.`);
      return facts;
    },
    checkProjections(projections: ProjectionTrace) {
      for (const [index, entry] of archive.cases.entries()) {
        if (projections.baseline[index]?.sha256 !== entry.baselineSha256
          || projections.candidate[index]?.sha256 !== entry.candidateSha256) {
          throw new Error(`Archived projection output differs for case ${entry.id}.`);
        }
      }
    },
  };
}
