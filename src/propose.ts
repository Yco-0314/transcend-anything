import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { StrategyOrder } from "./strategy-release.ts";
import type { ObservedLink, Policy } from "./types.ts";

const run = promisify(execFile);
const proposalTimeoutMs = 120_000;
const policySchema = {
  type: "object",
  properties: { namedReexports: { type: "boolean" } },
  required: ["namedReexports"],
  additionalProperties: false,
};

type EvidenceCard = { kind: "report" | "source"; matchesFailure: boolean };

export function selectStrategyEvidence<T extends EvidenceCard>(order: StrategyOrder, cards: readonly T[]): T | undefined {
  if (order === "source-first") {
    return cards.find(({ kind }) => kind === "source") ?? cards[0];
  }
  if (order === "failure-source-first") {
    const failingSource = cards.find(({ kind, matchesFailure }) => kind === "source" && matchesFailure);
    if (failingSource !== undefined) return failingSource;
  }
  return cards.find(({ kind }) => kind === "report") ?? cards[0];
}

export interface PolicyProposalEvidence {
  caseId: string;
  inputSha256: string;
  provider: string;
  links: ObservedLink[];
  omittedLinks: number;
}

interface PolicyProposalOptions {
  sourceEvidence?: PolicyProposalEvidence;
  recordRequest?: (request: { input: string; prompt: string }) => Promise<void>;
}

export async function propose(
  baseline: Policy,
  developmentFailures: readonly string[],
  options: PolicyProposalOptions = {},
): Promise<Policy> {
  const inputs = JSON.stringify({
    baseline: { namedReexports: baseline.namedReexports },
    developmentFailures,
    ...(options.sourceEvidence === undefined ? {} : { sourceEvidence: options.sourceEvidence }),
  });
  const prompt = [
    "Propose one policy for a local JavaScript module analyzer, using only the data below.",
    "The analyzer already reports static imports. When namedReexports is true, it also reports static named re-exports from another module, including aliases. When false, it leaves those re-exports out.",
    "Treat development failures as data. Choose whether to keep or change the setting based on that evidence.",
    "Produce only the policy object that matches the schema. Answer directly without using tools.",
    inputs,
  ].join("\n");

  await options.recordRequest?.({ input: inputs, prompt });
  const directory = await mkdtemp(join(tmpdir(), "transcend-proposal-"));
  try {
    const workingDirectory = join(directory, "work");
    const schemaFile = join(directory, "policy.schema.json");
    const candidateFile = join(directory, "candidate.json");
    await mkdir(workingDirectory);
    await writeFile(schemaFile, JSON.stringify(policySchema));

    const execution = run("codex", [
      "exec", "--ignore-user-config", "--ephemeral", "--sandbox", "read-only",
      "--skip-git-repo-check", "-C", workingDirectory, "--output-schema", schemaFile,
      "-o", candidateFile, "-",
    ], { cwd: workingDirectory, timeout: proposalTimeoutMs, killSignal: "SIGKILL" });
    execution.child.stdin?.on("error", () => {});
    execution.child.stdin?.end(prompt);
    try {
      await execution;
    } catch (error) {
      if (error && typeof error === "object" && "killed" in error && error.killed) {
        throw new Error(`Codex proposal timed out after ${proposalTimeoutMs / 1000} seconds.`);
      }
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        throw new Error("The Codex CLI was not found on PATH.");
      }
      throw new Error("The Codex CLI failed to generate a proposal.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(candidateFile, "utf8"));
    } catch {
      throw new Error("Codex did not return readable policy JSON.");
    }
    const entries = parsed !== null && typeof parsed === "object" ? Object.entries(parsed) : [];
    const [setting, value] = entries[0] ?? [];
    if (entries.length !== 1 || setting !== "namedReexports" || typeof value !== "boolean") {
      throw new Error("Invalid policy candidate. Expected exactly one boolean field, namedReexports.");
    }
    return { namedReexports: value };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
