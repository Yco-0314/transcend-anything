import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { preparePath } from "./reasoning-path.ts";
import { prepareSat } from "./reasoning-sat.ts";
import { scoreReasoningCases, type ReasoningCase } from "./reasoning-family.ts";
import { runPayoffArms, type PayoffHistory } from "./reasoning-payoff.ts";

const problemTypes = { "cnf-sat": prepareSat, "weighted-path": preparePath };
type Family = keyof typeof problemTypes;
const families = ["cnf-sat", "weighted-path"] as const;
type Arm = "fixed" | "reset" | "inherited";
type Control = "fixed" | "reset" | "frozen";
type Case = ReasoningCase & { family: Family };
type Round = { id: string; development: Case[]; holdout: Case[] };
type Packet = { schemaVersion: 1 | 2 | 3; policyAttempts: number; workBudget: number; rounds: Round[]; adoptionHorizon?: number };
type PolicyEvidence = { policy: string; attempts: number; qualified: number; wins: number };
const packetLimit = 512 * 1024;
const reportLimit = 8 * 1024 * 1024;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

function record(value: unknown, keys: string[], description: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length
      || !keys.every((key) => Object.hasOwn(value, key))) throw new Error("Invalid reasoning " + description + ".");
  return value as Record<string, unknown>;
}

function boundedInt(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= maximum;
}

function isFamily(value: unknown): value is Family {
  return typeof value === "string" && Object.hasOwn(problemTypes, value);
}

function decodePacket(input: Buffer): Packet {
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
  const keys = ["schemaVersion", "policyAttempts", "workBudget", "rounds"];
  if (raw?.schemaVersion === 2 || raw?.schemaVersion === 3) keys.push("adoptionHorizon");
  const { schemaVersion, policyAttempts, workBudget, rounds, adoptionHorizon } = record(raw, keys, "campaign");
  if ((schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3) || !boundedInt(policyAttempts, 3) || !boundedInt(workBudget, 1_000_000)
      || (schemaVersion !== 1 && !boundedInt(adoptionHorizon, 10_000))
      || !Array.isArray(rounds) || rounds.length < 3 || rounds.length > 8) {
    throw new Error("Invalid reasoning campaign version, budget, or round count.");
  }
  const solverVersion = schemaVersion === 1 ? 1 : 2;
  const caseIds = new Set<string>();
  const problemKeys = new Set<string>();
  const roundIds = new Set<string>();

  function decodeCases(value: unknown): Case[] {
    if (!Array.isArray(value) || value.length > 24) throw new Error("Invalid reasoning case list.");
    const cases = value.map((row) => {
      const { id, family, input } = record(row, ["id", "family", "input"], "case");
      if (typeof id !== "string" || !identifier.test(id) || caseIds.has(id) || !isFamily(family)) {
        throw new Error("Invalid or repeated reasoning case ID or family.");
      }
      const problem = problemTypes[family](input, solverVersion);
      const key = family + ":" + problem.key;
      if (problemKeys.has(key)) throw new Error("Reused reasoning problem: " + id + ".");
      problemKeys.add(key);
      caseIds.add(id);
      return { id, family, problem };
    });
    if (!families.every((family) => cases.some((entry) => entry.family === family))) {
      throw new Error("Reasoning phases must contain both problem families.");
    }
    return cases;
  }

  return { schemaVersion, policyAttempts, workBudget, adoptionHorizon: adoptionHorizon as number | undefined, rounds: rounds.map((row) => {
    const { id, development, holdout } = record(row, ["id", "development", "holdout"], "round");
    if (typeof id !== "string" || !identifier.test(id) || roundIds.has(id)) throw new Error("Invalid or repeated reasoning round ID.");
    roundIds.add(id);
    return { id, development: decodeCases(development), holdout: decodeCases(holdout) };
  }) };
}

function emptyEvidence(policies: readonly string[]): PolicyEvidence[] {
  return policies.map((policy) => ({ policy, attempts: 0, qualified: 0, wins: 0 }));
}

function candidateOrder(prior: readonly PolicyEvidence[]) {
  const seen = prior.filter(({ attempts }) => attempts > 0).sort((a, b) =>
    (b.wins + 1) / (b.attempts + 2) - (a.wins + 1) / (a.attempts + 2));
  const fresh = prior.filter(({ attempts }) => attempts === 0);
  if (!seen.length) return fresh;
  return [...seen.slice(0, 1), ...fresh.slice(0, 1), ...seen.slice(1), ...fresh.slice(1)];
}

function choosePolicy(development: readonly Case[], order: readonly PolicyEvidence[], workBudget: number) {
  const attempts = order.map(({ policy }) => {
    const cases = scoreReasoningCases(development, policy, workBudget);
    return { policy, cases, work: cases.reduce((sum, item) => sum + item.work, 0), accepted: cases.every(({ verified }) => verified) };
  });
  const choice = attempts.filter(({ accepted }) => accepted).sort((a, b) => a.work - b.work)[0];
  return { attempts, selected: choice?.policy ?? null };
}

function runFamily(round: Round, family: Family, policyAttempts: number, workBudget: number, history: PolicyEvidence[]) {
  const development = round.development.filter((entry) => entry.family === family);
  const holdout = round.holdout.filter((entry) => entry.family === family);
  function lane(arm: Arm) {
    const prior = arm === "inherited" ? structuredClone(history) : emptyEvidence(development[0].problem.policies);
    const order = arm === "fixed" ? prior.slice(0, 1) : candidateOrder(prior).slice(0, policyAttempts);
    const { attempts, selected } = choosePolicy(development, order, workBudget);
    if (arm === "inherited") {
      for (const attempt of attempts) {
        const evidence = history.find(({ policy }) => policy === attempt.policy)!;
        evidence.attempts++;
        if (attempt.accepted) evidence.qualified++;
        if (attempt.policy === selected) evidence.wins++;
      }
    }
    return { prior, development: attempts, selected, holdout: selected === null ? [] : scoreReasoningCases(holdout, selected, workBudget) };
  }
  return { family, holdoutCases: holdout.length, arms: { fixed: lane("fixed"), reset: lane("reset"), inherited: lane("inherited") } };
}

type Lane = { development: readonly { work: number }[]; holdout: ReturnType<typeof scoreReasoningCases> };
type FamilyResult = {
  family: Family;
  holdoutCases: number;
  arms: Record<Arm, Lane> & { frozen?: Lane };
};

function runPayoffFamily(round: Round, family: Family,
  options: { policyAttempts: number; workBudget: number; adoptionHorizon: number }, history: PayoffHistory,
  frozenHistory?: PayoffHistory,
) {
  const development = round.development.filter((entry) => entry.family === family);
  const holdout = round.holdout.filter((entry) => entry.family === family);
  return { family, holdoutCases: holdout.length, arms: runPayoffArms(development, holdout, options, history, frozenHistory) };
}

function summarizeFamily(rows: FamilyResult[], family: Family, includeFrozen: boolean) {
  const expected = rows.reduce((total, row) => total + row.holdoutCases, 0);
  function totals(arm: Arm | "frozen") {
    let verified = 0;
    let developmentWork = 0;
    let holdoutWork = 0;
    for (const row of rows) {
      const lane = row.arms[arm];
      for (const attempt of lane.development) developmentWork += attempt.work;
      for (const score of lane.holdout) {
        if (score.verified) verified++;
        holdoutWork += score.work;
      }
    }
    return { verified, developmentWork, holdoutWork, totalWork: developmentWork + holdoutWork };
  }
  const results = { fixed: totals("fixed"), reset: totals("reset"), inherited: totals("inherited"),
    ...(includeFrozen ? { frozen: totals("frozen") } : {}) };
  const equalCoverage = Object.values(results).every(({ verified }) => verified === expected);
  return { family, expected, equalCoverage, arms: results };
}

function compareHoldoutCases(rows: FamilyResult[], rounds: string[], control: Control) {
  let missing: { round: string; id: string; inheritedStatus: string } | null = null;
  let largestIncrease: { round: string; id: string; controlWork: number; inheritedWork: number } | null = null;
  let largestReduction: typeof largestIncrease = null;
  for (const [index, row] of rows.entries()) {
    const round = rounds[index];
    const inherited = new Map(row.arms.inherited.holdout.map((score) => [score.id, score]));
    for (const baseline of row.arms[control].holdout) {
      if (!baseline.verified) continue;
      const compared = inherited.get(baseline.id);
      if (!compared?.verified) {
        missing ??= { round, id: baseline.id, inheritedStatus: compared?.status ?? "unselected" };
        continue;
      }
      const difference = compared.work - baseline.work;
      const entry = { round, id: baseline.id, controlWork: baseline.work, inheritedWork: compared.work };
      if (difference > (largestIncrease ? largestIncrease.inheritedWork - largestIncrease.controlWork : 0)) largestIncrease = entry;
      if (difference < (largestReduction ? largestReduction.inheritedWork - largestReduction.controlWork : 0)) largestReduction = entry;
    }
  }
  return { control, missing, largestIncrease, largestReduction };
}

function analyzeCampaign(input: Buffer) {
  const { schemaVersion, rounds, policyAttempts, workBudget, adoptionHorizon } = decodePacket(input);
  const history = Object.fromEntries(families.map((family) => [family,
    emptyEvidence(rounds[0].development.find((entry) => entry.family === family)!.problem.policies),
  ])) as Record<Family, PolicyEvidence[]>;
  const payoff = { "cnf-sat": new Map() as PayoffHistory, "weighted-path": new Map() as PayoffHistory };
  const includeFrozen = schemaVersion === 3;
  const controls: Control[] = includeFrozen ? ["fixed", "reset", "frozen"] : ["fixed", "reset"];
  const frozen = includeFrozen ? structuredClone(payoff) : undefined;
  const results = rounds.map((round, index) => ({ id: round.id, families: families.map((family) => {
    if (schemaVersion === 1) return runFamily(round, family, policyAttempts, workBudget, history[family]);
    // Round one trains this arm at full cost. Later rounds can read that history but only update their own copy.
    const frozenHistory = frozen && (index === 0 ? frozen[family] : structuredClone(frozen[family]));
    return runPayoffFamily(round, family, { workBudget, policyAttempts, adoptionHorizon: adoptionHorizon! },
      payoff[family], frozenHistory);
  }) }));
  const comparison = families.map((family) => {
    const rows = results.map((round) => round.families.find((row) => row.family === family)!);
    const summary = summarizeFamily(rows, family, includeFrozen);
    return { ...summary, witnesses: controls.map((control) => ({
      ...compareHoldoutCases(rows, results.map(({ id }) => id), control),
      selectionCostErasedSavings: summary.equalCoverage && summary.arms.inherited.holdoutWork < summary.arms[control].holdoutWork
        && summary.arms.inherited.totalWork >= summary.arms[control].totalWork,
    })) };
  });
  const improved = comparison.every(({ equalCoverage, arms }) => equalCoverage && controls.every((control) =>
    arms.inherited.totalWork <= arms[control].totalWork && arms.inherited.holdoutWork <= arms[control].holdoutWork))
    && controls.every((control) => comparison.some(({ arms }) => arms.inherited.totalWork < arms[control].totalWork));
  return { schemaVersion, method: schemaVersion === 1 ? "paired-reasoning-policy@1" : `payoff-reasoning-policy@${schemaVersion}`,
    inputSha256: createHash("sha256").update(input).digest("hex"), policyAttempts, workBudget,
    ...(schemaVersion !== 1 ? { adoptionHorizon } : {}), ...(includeFrozen ? { frozenAfterRound: rounds[0].id } : {}), rounds: results,
    summary: { outcome: improved ? "improved" as const : "not-demonstrated" as const, families: comparison } };
}

export async function runReasoningCampaign(workspace: string, path: string) {
  const input = await readBounded(path, packetLimit);
  const report = analyzeCampaign(input);
  const bytes = Buffer.from(json(report));
  if (bytes.length > reportLimit) throw new Error("Reasoning campaign report exceeds its archive budget.");
  const runDirectory = await writeLocalArchive(workspace, "reasoning-campaign", { "input.json": input, "report.json": bytes });
  return { runDirectory, report };
}

export async function replayReasoningCampaign(directory: string) {
  const runDirectory = await realpath(directory);
  const [input, saved] = await Promise.all([
    readBounded(join(runDirectory, "input.json"), packetLimit),
    readBounded(join(runDirectory, "report.json"), reportLimit),
  ]);
  const report = analyzeCampaign(input);
  if (!saved.equals(Buffer.from(json(report)))) throw new Error("Reasoning campaign report differs from its replay.");
  return { runDirectory, report };
}
