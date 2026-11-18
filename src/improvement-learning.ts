import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { evaluateImprovement, isImprovementDomain, validateImprovementCases, type ImprovementDomain } from "./improvement-domains.ts";
import { validateLearningCohorts } from "./improvement-learning-cohort.ts";
import { sameEvaluationResults } from "./improvement-learning-consistency.ts";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";

type Phase = "development" | "holdout";
type Arm = "fixed" | "reset" | "learning";
type Status = "accepted" | "rejected" | "error" | "timeout";
type Checks = Awaited<ReturnType<typeof evaluateImprovement>>["checks"];
type Evidence = { accepted: number; rejected: number };
type History = Record<string, Evidence>;
type JsonRecord = Record<string, unknown>;
type CampaignCase = { id: string; input: unknown; expected: unknown; protected?: boolean };

interface Round {
  id: string;
  family: string;
  kind: ImprovementDomain;
  phase: Phase;
  developmentCases: CampaignCase[];
  cases: CampaignCase[];
  candidates: JsonRecord;
}

interface Packet {
  schemaVersion: 1 | 2;
  evidence: "fixture" | "offline";
  model: string;
  actions: string[];
  fixedAction: string;
  attemptBudget: number;
  deadlineMs: number;
  rounds: Round[];
}

interface Observation {
  action: string;
  candidateSha256: string | null;
  status: Status;
  elapsedMs: number;
  checks?: Checks;
  error?: string;
}

interface RoundResult {
  id: string;
  family: string;
  kind: ImprovementDomain;
  phase: Phase;
  inherited: History;
  trials: Observation[];
  selected: string | null;
  evaluation: Observation | null;
  accepted: boolean;
}

const identifier = /^[a-z][a-z0-9-]{0,62}$/u;
const maxPacketBytes = 8 * 1024 * 1024;
export { maxPacketBytes as learningPacketByteLimit, validatePacket as validateLearningPacket, observe as observeLearningCandidate };
const policyModel = "deterministic-action-search-v1";

function record(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function named(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}

function boundedInteger(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
}

function expectedFields(value: JsonRecord, keys: string[], optional: string[] = []) {
  return keys.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => keys.includes(key) || optional.includes(key));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (record(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function validatePacket(value: unknown): Packet {
  if (!record(value) || !expectedFields(value, ["schemaVersion", "evidence", "model", "actions", "attemptBudget", "deadlineMs", "rounds"], ["fixedAction"])
      || (value.schemaVersion !== 1 && value.schemaVersion !== 2) || (value.evidence !== "fixture" && value.evidence !== "offline")
      || typeof value.model !== "string" || value.model.trim() === "" || value.model.length > 200
      || !Array.isArray(value.actions) || value.actions.length < 2 || value.actions.length > 16
      || !value.actions.every(named) || new Set(value.actions).size !== value.actions.length
      || !boundedInteger(value.attemptBudget, value.actions.length) || !boundedInteger(value.deadlineMs, 30_000)
      || !Array.isArray(value.rounds) || value.rounds.length < 3 || value.rounds.length > 64) {
    throw new Error("Invalid improvement learning campaign. Declare a shared action catalog, budget, deadline, and rounds.");
  }
  if (Object.hasOwn(value, "fixedAction") && (typeof value.fixedAction !== "string" || !value.actions.includes(value.fixedAction))) {
    throw new Error("The fixed action must appear in the declared action catalog.");
  }

  const roundIds = new Set<string>();
  const caseIds = new Set<string>();
  const caseInputs = new Set<string>();
  let developmentRounds = 0;
  let holdoutRounds = 0;
  for (const round of value.rounds) {
    if (!record(round) || !expectedFields(round, ["id", "family", "kind", "phase", "developmentCases", "cases", "candidates"])
        || !named(round.id) || roundIds.has(round.id) || !named(round.family)
        || !isImprovementDomain(round.kind)
        || (round.phase !== "development" && round.phase !== "holdout")
        || !record(round.candidates) || !expectedFields(round.candidates, value.actions)) {
      throw new Error("Invalid or repeated improvement learning round or candidate catalog.");
    }
    roundIds.add(round.id);
    if (round.phase === "holdout") holdoutRounds++;
    else {
      if (holdoutRounds) throw new Error("Improvement learning development rounds must precede every holdout round.");
      developmentRounds++;
    }
    for (const cases of [round.developmentCases, round.cases]) {
      validateImprovementCases(cases);
      for (const item of cases as { id: string; input: unknown }[]) {
        if (caseIds.has(item.id)) throw new Error(`Improvement learning case ID reused: ${item.id}.`);
        if (value.schemaVersion === 1) {
          const input = canonical([round.kind, item.input]);
          if (caseInputs.has(input)) throw new Error(`Improvement learning case input reused: ${item.id}.`);
          caseInputs.add(input);
        }
        caseIds.add(item.id);
      }
    }
  }
  if (developmentRounds < 1 || holdoutRounds < 2) {
    throw new Error("Improvement learning requires a development round and at least two separate holdout rounds.");
  }
  const packet = { ...value, fixedAction: value.fixedAction ?? value.actions[0] } as unknown as Packet;
  if (packet.schemaVersion === 2) validateLearningCohorts(packet.rounds);
  else validateLearningCohorts(packet.rounds.filter(round => round.kind === "record-linkage"));
  return packet;
}

function emptyHistory(actions: string[]): History {
  return Object.fromEntries(actions.map((action) => [action, { accepted: 0, rejected: 0 }]));
}

function candidateOrder(actions: string[], history: History): string[] {
  const score = ({ accepted, rejected }: Evidence) => (accepted + 1) / (accepted + rejected + 2);
  return actions.toSorted((a, b) => score(history[b]) - score(history[a]));
}

async function observe(round: Round, action: string, cases: unknown[], deadlineMs: number): Promise<Observation> {
  const candidate = round.candidates[action];
  const started = performance.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Evaluation exceeded the ${deadlineMs} ms deadline.`);
      controller.abort(error);
      reject(error);
    }, deadlineMs);
  });
  try {
    const { checks } = await Promise.race([evaluateImprovement(round.kind, candidate, cases, { signal: controller.signal }), timeout]);
    const elapsedMs = performance.now() - started;
    const candidateSha256 = digestImprovement(canonical(candidate));
    if (elapsedMs >= deadlineMs) return { action, candidateSha256, status: "timeout", elapsedMs, checks };
    return { action, candidateSha256, status: checks.every(({ passed }) => passed) ? "accepted" : "rejected", elapsedMs, checks };
  } catch (cause) {
    const elapsedMs = performance.now() - started;
    const error = cause instanceof Error ? cause.message : String(cause);
    const timedOut = controller.signal.aborted || elapsedMs >= deadlineMs || (cause instanceof Error && cause.name === "TimeoutError");
    return { action, candidateSha256: null, status: timedOut ? "timeout" : "error", elapsedMs, error };
  } finally {
    clearTimeout(timer);
  }
}

async function executeRound(packet: Packet, round: Round, arm: Arm | "frozen", history: History): Promise<RoundResult> {
  const inherited = structuredClone(history);
  const order = arm === "fixed" ? [packet.fixedAction] : candidateOrder(packet.actions, inherited);
  const trials: Observation[] = [];
  let selected: string | null = null;
  for (const action of order.slice(0, packet.attemptBudget)) {
    const trial = await observe(round, action, round.developmentCases, packet.deadlineMs);
    trials.push(trial);
    if (trial.status === "accepted") {
      selected = action;
      break;
    }
  }
  const evaluation = selected === null ? null : await observe(round, selected, round.cases, packet.deadlineMs);
  return { id: round.id, family: round.family, kind: round.kind, phase: round.phase, inherited, trials,
    selected, evaluation, accepted: evaluation?.status === "accepted" };
}

function totals(rounds: RoundResult[]) {
  const trials = rounds.flatMap((round) => round.trials);
  const evaluations = rounds.flatMap(({ evaluation }) => evaluation === null ? [] : [evaluation]);
  const all = [...trials, ...evaluations];
  const count = (status: Status) => all.filter((item) => item.status === status).length;
  return {
    rounds: rounds.length,
    acceptedRounds: rounds.filter(({ accepted }) => accepted).length,
    candidateAttempts: trials.length,
    validationAttempts: evaluations.length,
    totalEvaluations: all.length,
    acceptedEvaluations: count("accepted"),
    rejectedEvaluations: count("rejected"),
    errors: count("error"),
    timeouts: count("timeout"),
    evaluationMs: all.reduce((sum, item) => sum + item.elapsedMs, 0),
  };
}

function summarize(rounds: RoundResult[], developmentFamilies: string[]) {
  const heldOut = rounds.filter(({ phase }) => phase === "holdout");
  return {
    rounds,
    total: totals(rounds),
    development: totals(rounds.filter(({ phase }) => phase === "development")),
    heldOut: totals(heldOut),
    heldOutSeen: totals(heldOut.filter(({ family }) => developmentFamilies.includes(family))),
    heldOutUnseen: totals(heldOut.filter(({ family }) => !developmentFamilies.includes(family))),
  };
}

type RoundPair = readonly [RoundResult, RoundResult];
type CaseSuites = Map<string, CampaignCase[]>;

function qualifiedChecks(evaluation: Observation | null) {
  return evaluation?.status === "accepted" || evaluation?.status === "rejected" ? evaluation.checks : undefined;
}

function compareCases(pairs: readonly RoundPair[], suites: CaseSuites) {
  let bothPassed = 0, bothFailed = 0, fixed = 0, regressed = 0, protectedRegressions = 0;
  let onlyLearningScored = 0, onlyControlScored = 0, neitherScored = 0, total = 0;
  let protectedOnlyLearningScored = 0, protectedOnlyControlScored = 0, protectedNeitherScored = 0;
  let firstProtectedRegression: { round: string; id: string } | null = null;
  let firstProtectedOnlyControlScored: { round: string; id: string } | null = null;
  for (const [learning, control] of pairs) {
    const cases = suites.get(learning.id)!;
    total += cases.length;
    const current = qualifiedChecks(learning.evaluation);
    const baseline = qualifiedChecks(control.evaluation);
    if (!current || !baseline) {
      const protectedCases = cases.filter((item) => item.protected);
      if (current) {
        onlyLearningScored += cases.length;
        protectedOnlyLearningScored += protectedCases.length;
      } else if (baseline) {
        onlyControlScored += cases.length;
        protectedOnlyControlScored += protectedCases.length;
        if (protectedCases.length) firstProtectedOnlyControlScored ??= { round: learning.id, id: protectedCases[0].id };
      } else {
        neitherScored += cases.length;
        protectedNeitherScored += protectedCases.length;
      }
      continue;
    }
    // Both checks arrays come from evaluating the same ordered case suite.
    for (const [index, check] of current.entries()) {
      if (check.passed && baseline[index].passed) bothPassed++;
      else if (check.passed) fixed++;
      else if (!baseline[index].passed) bothFailed++;
      else {
        regressed++;
        if (check.protected) {
          protectedRegressions++;
          firstProtectedRegression ??= { round: learning.id, id: check.id };
        }
      }
    }
  }
  return { total, bothPassed, bothFailed, fixed, regressed, onlyLearningScored, onlyControlScored, neitherScored,
    protectedRegressions, firstProtectedRegression, protectedOnlyLearningScored, protectedOnlyControlScored,
    protectedNeitherScored, firstProtectedOnlyControlScored };
}

function compare(learning: RoundResult[], baseline: RoundResult[], suites?: CaseSuites) {
  const pairs = learning.map((item, i) => [item, baseline[i]] as const);
  const heldOut = pairs.filter(([item]) => item.phase === "holdout");
  const sameSelectedActions = heldOut.every(([a, b]) => a.selected === b.selected);
  const sameSelectedArtifacts = heldOut.every(([a, b]) => a.evaluation?.candidateSha256 === b.evaluation?.candidateSha256);
  const sameSearchTrace = heldOut.every(([a, b]) =>
    canonical(a.trials.map(({ candidateSha256 }) => candidateSha256)) === canonical(b.trials.map(({ candidateSha256 }) => candidateSha256)));
  const consistent = pairs.every(([a, b]) => sameEvaluationResults(a, b));
  const failedExecution = (round: RoundResult) => [...round.trials, round.evaluation]
    .some((run) => run?.status === "error" || run?.status === "timeout");
  const issues = pairs.some(([a, b]) => failedExecution(a) || failedExecution(b));
  const attempts = (round: RoundResult) => round.trials.length + Number(round.evaluation !== null);
  const evaluationDelta = heldOut.reduce((delta, [a, b]) => delta + attempts(a) - attempts(b), 0);
  const wins = heldOut.filter(([a, b]) => a.accepted && !b.accepted).length;
  const losses = heldOut.filter(([a, b]) => !a.accepted && b.accepted).length;
  const acceptanceDelta = wins - losses;
  const pairedCases = suites && compareCases(heldOut, suites);
  let observed = "same-acceptance-and-evaluations";
  if (issues || !consistent) observed = "inconclusive-execution";
  else if (sameSearchTrace && sameSelectedArtifacts) observed = "identical-search";
  else if (acceptanceDelta > 0) observed = "higher-acceptance";
  else if (acceptanceDelta < 0) observed = "lower-acceptance";
  else if (pairedCases && (pairedCases.onlyLearningScored || pairedCases.onlyControlScored)) observed = "different-validation-coverage";
  else if (pairedCases && pairedCases.neitherScored === pairedCases.total) observed = "no-independent-scores";
  else if (pairedCases && (pairedCases.fixed || pairedCases.regressed)) observed = "different-case-outcomes";
  else if (evaluationDelta < 0) observed = "same-acceptance-fewer-evaluations";
  else if (evaluationDelta > 0) observed = "same-acceptance-more-evaluations";

  return { observed, acceptanceDelta, evaluationDelta, wins, losses, ties: heldOut.length - wins - losses,
    sameSearchTrace, sameSelectedActions, sameSelectedArtifacts, consistent,
    ...(pairedCases && { pairedCases }) };
}

export async function runImprovementLearning(workspace: string, packetPath: string) {
  const bytes = await readFile(resolve(packetPath));
  if (bytes.length > maxPacketBytes) throw new Error("Improvement learning campaign exceeds the packet size budget.");
  const packet = validatePacket(JSON.parse(bytes.toString("utf8")));
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const [harness, evaluator, consistency] = await Promise.all([
    readFile(new URL(import.meta.url)), readFile(new URL(`./improvement-domains.${extension}`, import.meta.url)),
    readFile(new URL(`./improvement-learning-consistency.${extension}`, import.meta.url)),
  ]);
  const linkage = packet.rounds.some(round => round.kind === "record-linkage");
  const cohortModules = packet.schemaVersion === 2 || linkage ? Object.fromEntries(await Promise.all(
    ["improvement-learning-cohort", "improvement-identity", ...(linkage ? ["record-linkage"] : [])].map(async (name) =>
      [name, digestImprovement(await readFile(new URL(`./${name}.${extension}`, import.meta.url)))]),
  )) : undefined;
  const runDirectory = resolve(workspace, "runs", `improvement-learning-${randomUUID()}`);
  await mkdir(runDirectory, { recursive: true });
  await writeFile(join(runDirectory, "packet.json"), bytes, { flag: "wx" });

  const results: Record<Arm, RoundResult[]> = { fixed: [], reset: [], learning: [] };
  const learned = emptyHistory(packet.actions);
  const frozenRounds: RoundResult[] = [];
  let frozenHistory: History | undefined;
  for (const round of packet.rounds) {
    results.fixed.push(await executeRound(packet, round, "fixed", emptyHistory(packet.actions)));
    results.reset.push(await executeRound(packet, round, "reset", emptyHistory(packet.actions)));
    const learning = await executeRound(packet, round, "learning", learned);
    results.learning.push(learning);
    if (packet.schemaVersion === 2) {
      if (round.phase === "development") frozenRounds.push(learning);
      else {
        frozenHistory ??= structuredClone(learned);
        frozenRounds.push(await executeRound(packet, round, "frozen", frozenHistory));
      }
    }
    if (round.phase === "development" || packet.schemaVersion === 2) {
      for (const { action, status } of learning.trials) {
        if (status === "accepted" || status === "rejected") learned[action][status]++;
      }
    }
  }

  const familyNames = (phase: Phase) => [...new Set(packet.rounds.filter((round) => round.phase === phase).map(({ family }) => family))];
  const development = familyNames("development");
  const holdout = familyNames("holdout");
  const fixed = summarize(results.fixed, development);
  const reset = summarize(results.reset, development);
  const learning = summarize(results.learning, development);
  const frozen = packet.schemaVersion === 2 ? summarize(frozenRounds, development) : undefined;
  const suites: CaseSuites | undefined = frozen ? new Map(packet.rounds.map((round) => [round.id, round.cases])) : undefined;
  function comparisons(start: number) {
    const current = results.learning.slice(start);
    const against = (control: RoundResult[]) => compare(current, control.slice(start), suites);
    return { fixed: against(results.fixed), reset: against(results.reset), ...(frozen && { frozen: against(frozenRounds) }) };
  }
  const afterFirstHoldout = results.learning.findIndex((round) => round.phase === "holdout") + 1;
  const report = {
    schemaVersion: packet.schemaVersion,
    mode: "offline-candidate-catalog",
    evidence: packet.evidence,
    packetSha256: digestImprovement(bytes),
    implementation: { harnessSha256: digestImprovement(harness), evaluatorSha256: digestImprovement(evaluator),
      consistencySha256: digestImprovement(consistency), node: process.version,
      ...(cohortModules && { cohortModules }) },
    runDirectory,
    model: frozen ? "forward-action-search-v2" : policyModel,
    declaredCatalogModel: packet.model,
    budget: { candidateAttemptsPerRound: packet.attemptBudget, validationAttemptsPerRound: 1, deadlineMsPerEvaluation: packet.deadlineMs },
    actions: packet.actions,
    fixedAction: packet.fixedAction,
    families: { development, holdoutSeen: holdout.filter((family) => development.includes(family)),
      holdoutUnseen: holdout.filter((family) => !development.includes(family)) },
    arms: { fixed, reset, learning, ...(frozen && { frozen }) },
    comparisons: comparisons(0),
    ...(frozen && { continuation: { rounds: results.learning.slice(afterFirstHoldout).map(({ id }) => id),
      comparisons: comparisons(afterFirstHoldout) } }),
    uncertainty: "Descriptive results for the supplied offline catalog and cases. Task sampling, catalog provenance, and transfer to live model calls remain unmeasured.",
  };
  await writeFile(join(runDirectory, "report.json"), encodeImprovement(report), { flag: "wx" });
  return report;
}
