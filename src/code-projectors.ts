import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Analysis, EvidenceFacts, Policy } from "./types.ts";

export interface CodeRevisions {
  baselineCommit: string;
  candidateCommit: string;
  baselineSourceSha256: string;
  candidateSourceSha256: string;
}

export function sameCodeRevisions(left: CodeRevisions, right: CodeRevisions | undefined): boolean {
  return right != null && left.baselineCommit === right.baselineCommit
    && left.candidateCommit === right.candidateCommit
    && left.baselineSourceSha256 === right.baselineSourceSha256
    && left.candidateSourceSha256 === right.candidateSourceSha256;
}

type Projector = (facts: EvidenceFacts, policy: Policy) => Promise<Analysis>;

export interface CodeProjectors {
  baseline: Projector;
  candidate: Projector;
}

const run = promisify(execFile);
const projectionPath = "src/project-observations.ts";
const baselineFile = "baseline-projector.ts";
const candidateFile = "candidate-projector.ts";
const sha = (source: string) => createHash("sha256").update(source).digest("hex");

export async function collectCodeRevisions(project: string, baselineRef: string, candidateRef: string) {
  async function git(...args: string[]): Promise<string> {
    const result = await run("git", args, { cwd: project, encoding: "utf8", timeout: 10_000 });
    return result.stdout;
  }

  async function resolveCommit(ref: string): Promise<string> {
    return (await git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`)).trim();
  }

  const [baselineCommit, candidateCommit] = await Promise.all([
    resolveCommit(baselineRef), resolveCommit(candidateRef),
  ]);
  const parents = (await git("show", "-s", "--format=%P", candidateCommit)).trim();
  if (parents !== baselineCommit) {
    throw new Error("Code candidate must be a single commit directly on top of the baseline.");
  }
  const changed = await git("diff", "--name-only", "--no-renames", "-z", baselineCommit, candidateCommit);
  if (changed !== projectionPath + "\0") {
    throw new Error(`Code candidates can only change ${projectionPath}.`);
  }
  const [baselineSource, candidateSource] = await Promise.all([
    git("show", `${baselineCommit}:${projectionPath}`),
    git("show", `${candidateCommit}:${projectionPath}`),
  ]);
  const code: CodeRevisions = {
    baselineCommit,
    candidateCommit,
    baselineSourceSha256: sha(baselineSource),
    candidateSourceSha256: sha(candidateSource),
  };
  return { code, baselineSource, candidateSource };
}

export async function writeCodeSources(directory: string, baselineSource: string, candidateSource: string) {
  await Promise.all([
    writeFile(join(directory, baselineFile), baselineSource),
    writeFile(join(directory, candidateFile), candidateSource),
  ]);
}

export async function readCodeProjectors(directory: string, code: CodeRevisions): Promise<CodeProjectors> {
  const [baseline, candidate] = await Promise.all([
    readFile(join(directory, baselineFile), "utf8"),
    readFile(join(directory, candidateFile), "utf8"),
  ]);
  if (sha(baseline) !== code.baselineSourceSha256 || sha(candidate) !== code.candidateSourceSha256) {
    throw new Error("Archive projector sources differ from the recorded code revisions.");
  }
  return { baseline: subprocessProjector(baseline), candidate: subprocessProjector(candidate) };
}

const worker = `
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
const { source, facts, policy } = JSON.parse(readFileSync(0, "utf8"));
const javascript = stripTypeScriptTypes(source);
const url = "data:text/javascript;base64," + Buffer.from(javascript).toString("base64");
const { projectObservations } = await import(url);
const result = await projectObservations(facts, policy);
process.stdout.write(JSON.stringify(result));
`;

export function subprocessProjector(source: string): Projector {
  return async (facts, policy) => {
    const invocation = run(process.execPath, ["--permission", "--input-type=module", "-e", worker], {
      encoding: "utf8",
      env: {},
      timeout: 10_000,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024,
    });
    invocation.child.stdin?.on("error", () => {});
    invocation.child.stdin?.end(JSON.stringify({ source, facts, policy }));
    const { stdout } = await invocation;
    const projection = JSON.parse(stdout) as Analysis;
    if (!Array.isArray(projection?.edges) || !Array.isArray(projection?.unknowns)) {
      throw new Error("Code projector must return edges and unknowns arrays.");
    }
    return {
      provider: facts.provider,
      sourceEvidenceId: facts.sourceEvidenceId,
      edges: projection.edges,
      unknowns: projection.unknowns,
    };
  };
}
