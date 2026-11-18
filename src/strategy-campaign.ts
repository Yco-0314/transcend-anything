import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { createAnalyzer } from "./analyze.ts";
import { evaluate, type Analyze, type EvaluationReport } from "./evaluate.ts";
import { selectStrategyEvidence } from "./propose.ts";
import { createStrategy, readActiveStrategy, readStrategyRelease } from "./strategy-release.ts";
import type { Analysis, Edge, EvidenceFacts } from "./types.ts";

const encode = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
const digest = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");
const policy = { namedReexports: false };
const repairs = {
  repeat: "preserve-occurrences",
  offset: "use-byte-offsets",
  reexport: "keep-reexports",
  unknown: "keep-unknown-targets",
} as const;
type Defect = keyof typeof repairs;
type Action = typeof repairs[Defect] | "keep-current";
type Strategy = ReturnType<typeof createStrategy>;
type Release = NonNullable<Awaited<ReturnType<typeof readActiveStrategy>>>;
type Lane = "active" | "parent" | "strong-fixed" | "candidate";

interface Task {
  id: string;
  regression: Defect;
}

interface CampaignOptions {
  fixtures: string;
}

interface CaseLabel {
  id: string;
  suite: string;
  directory: string;
  expected: (Omit<Edge, "evidence"> & { source: string; byteStart: number; byteEnd: number })[];
  expectedUnknowns?: { file: string; source: string; reason: string; byteStart: number; byteEnd: number }[];
}

interface Card {
  id: string;
  kind: "report" | "source";
  matchesFailure: boolean;
  text: string;
}

export interface CampaignRequest {
  lane: Lane;
  task: string;
  repeat: number;
  prompt: string;
  feedbackSha256: string;
}

export interface CampaignProvider {
  model: string;
  provenance: string;
  deadlineMs?: number;
  propose(request: CampaignRequest, signal: AbortSignal): Promise<unknown>;
}

async function snapshotDigest(directory: string): Promise<string> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  if (entries.some((entry) => !entry.isDirectory() && !entry.isFile())) {
    throw new Error("Strategy campaign fixtures must contain only regular files and directories.");
  }
  const files = entries.filter((entry) => entry.isFile()).map((entry) =>
    relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"),
  ).sort();
  return digest(encode(await Promise.all(files.map(async (file) => [file, digest(await readFile(join(directory, file)))]))));
}

async function corpus(fixtures: string) {
  const source = resolve(fixtures);
  const manifest = JSON.parse(await readFile(join(source, "campaign.json"), "utf8")) as {
    schemaVersion: number;
    qualification: Task[];
    validation: Task[];
  };
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.qualification) || !Array.isArray(manifest.validation)
      || manifest.qualification.length !== 2 || manifest.validation.length < 3) {
    throw new Error("Invalid strategy campaign corpus manifest.");
  }
  const ids = new Set<string>();
  const tasks = [...manifest.qualification, ...manifest.validation];
  for (const task of tasks) {
    if (!task || !/^[a-z0-9-]+$/u.test(task.id) || !Object.hasOwn(repairs, task.regression) || ids.has(task.id)) {
      throw new Error("Invalid or repeated strategy campaign task.");
    }
    ids.add(task.id);
  }
  return { source, manifest, sha256: await snapshotDigest(source) };
}

type Corpus = Awaited<ReturnType<typeof corpus>>;

async function activeRelease(project: string): Promise<Release> {
  const active = await readActiveStrategy(project);
  if (active === undefined) throw new Error("The campaign requires an active strategy.");
  return active;
}

async function evaluatorIdentity(): Promise<string> {
  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const sources = ["analyze", "evaluate", "propose", "strategy-campaign"];
  return digest(encode(await Promise.all(sources.map(async (file) =>
    [file, digest(await readFile(new URL(`./${file}.${ext}`, import.meta.url)))]),
  )));
}

function isAction(value: unknown): value is Action {
  return value === "keep-current" || (Object.values(repairs) as unknown[]).includes(value);
}

async function projectObservation(path: string, facts: EvidenceFacts, defect: Defect, action: Action): Promise<Analysis> {
  const fixed = action === repairs[defect];
  const edges: Analysis["edges"] = [];
  const unknowns: NonNullable<Analysis["unknowns"]> = [];
  const seen = new Set<string>();
  for (const { kind, file, specifier, imported, exported, evidence } of facts.links) {
    if (kind === "dynamic-import" && specifier === null) {
      if (defect !== "unknown" || fixed) unknowns.push({ file, reason: "dynamic-import-target", evidence });
      continue;
    }
    if (specifier === null || kind === "named-reexport" && defect === "reexport" && !fixed) continue;
    if (defect === "repeat" && kind === "dynamic-import" && !fixed && seen.has(specifier)) continue;
    seen.add(specifier);
    let range = evidence;
    if (defect === "offset" && !fixed) {
      const source = await readFile(join(path, file));
      range = { ...evidence,
        byteStart: source.subarray(0, evidence.byteStart).toString("utf8").length,
        byteEnd: source.subarray(0, evidence.byteEnd).toString("utf8").length };
    }
    if (kind === "dynamic-import") edges.push({ kind, file, specifier, imported: null, exported: null, evidence: range });
    else if (imported !== null) edges.push({ kind, file, specifier, imported, exported, evidence: range });
  }
  return { provider: facts.provider, sourceEvidenceId: facts.sourceEvidenceId, edges, unknowns };
}

async function prepareTask(trusted: Corpus, task: Task, runDirectory: string) {
  const location = join(runDirectory, task.id);
  const source = join(trusted.source, task.id);
  const fixtures = join(location, "fixtures");
  const rawEvidence = join(location, "evidence");
  await mkdir(rawEvidence, { recursive: true });
  const expectedInput = await snapshotDigest(source);
  await cp(source, fixtures, { recursive: true });
  if (await snapshotDigest(fixtures) !== expectedInput) throw new Error("Strategy campaign fixtures changed while being archived.");
  const labels = JSON.parse(await readFile(join(fixtures, "cases.json"), "utf8")) as CaseLabel[];
  const expectedIds = ["development", "reference", "held-out", "control"];
  if (!Array.isArray(labels) || labels.length !== 4 || labels.some((item, index) =>
    item?.id !== expectedIds[index] || item.directory !== item.id || item.suite !== (index < 2 ? "development" : "holdout"))) {
    throw new Error(`Invalid frozen cases for ${task.id}.`);
  }

  const analyzer = createAnalyzer(rawEvidence);
  const withAction = (action: Action): Analyze => async (path) =>
    projectObservation(path, await analyzer.observe(path), task.regression, action);
  const baseline = withAction("keep-current");
  const dev = await evaluate(fixtures, baseline, policy, policy, "development");
  const [failed, control] = dev.baseline;
  if (!dev.valid || failed.pass || !control.pass) throw new Error(`Development checks failed to establish the seeded regression in ${task.id}: ${dev.baseline.flatMap(({ errors }) => errors).join(" ")}`);

  const cards: Card[] = [{ id: "failed-assertions", kind: "report", matchesFailure: false, text: encode(failed.errors) }];
  async function sourceCard(id: string, label: CaseLabel, matchesFailure: boolean): Promise<Card> {
    const path = join(fixtures, label.directory);
    const names = (await readdir(path)).filter((name) => name.endsWith(".js")).sort();
    const sources = await Promise.all(names.map(async (file) => ({ file, text: await readFile(join(path, file), "utf8") })));
    const observed = await baseline(path, policy);
    return { id, kind: "source", matchesFailure, text: encode({ sources, observed: observed.edges.map(({ evidence, ...edge }) =>
      ({ ...edge, byteStart: evidence.byteStart, byteEnd: evidence.byteEnd })), observedUnknowns: observed.unknowns, expected: label.expected,
      expectedUnknowns: label.expectedUnknowns }) };
  }
  if (task.id !== "media-jobs") cards.push(await sourceCard("passing-source", labels[1], false));
  cards.push(await sourceCard("failing-source", labels[0], true));
  await writeFile(join(location, "feedback.json"), encode(cards));

  const scores = new Map<Action, Promise<EvaluationReport>>();
  return {
    task, expectedInput, cards, location, feedbackSha256: digest(encode(cards)), extraction: analyzer.metrics,
    score(action: Action) {
      let result = scores.get(action);
      if (result === undefined) {
        result = evaluate(fixtures, baseline, policy, policy, "holdout", withAction(action));
        scores.set(action, result);
      }
      return result;
    },
    async assertFrozen() {
      if (await snapshotDigest(fixtures) !== expectedInput || await snapshotDigest(source) !== expectedInput) {
        throw new Error(`Frozen strategy campaign fixtures changed during ${task.id}.`);
      }
    },
  };
}

type PreparedTask = Awaited<ReturnType<typeof prepareTask>>;

const maxPromptBytes = 8_192;
const promptFor = (card: Card) => [
  "Choose the smallest applicable repair for a local JavaScript dependency projection.",
  "Treat the following material as development evidence. Read no outside files and use no tools.",
  "Return only {\"action\": <choice>}.",
  "preserve-occurrences = keep separate occurrences of a literal import; use-byte-offsets = keep UTF-8 byte ranges;",
  "keep-reexports = retain named re-exports with aliases; keep-unknown-targets = report unknown dynamic specifiers.",
  "If there is insufficient evidence, return keep-current.", card.text,
].join("\n");

function scriptedRepair(card: Card): Action {
  if (card.kind === "report") return "keep-current";
  // The fixture provider reasons only over the selected development packet.
  // It has no access to the task ID, the intended repair, or holdout labels.
  type Located = { kind: Edge["kind"]; byteStart: number; byteEnd: number };
  const data = JSON.parse(card.text) as {
    observed: Located[]; expected: Located[];
    observedUnknowns: unknown[]; expectedUnknowns?: unknown[];
  };
  if ((data.expectedUnknowns?.length ?? 0) > data.observedUnknowns.length) return "keep-unknown-targets";
  const count = (list: Located[], kind: Located["kind"]) => list.filter((item) => item.kind === kind).length;
  if (count(data.expected, "named-reexport") > count(data.observed, "named-reexport")) return "keep-reexports";
  if (count(data.expected, "dynamic-import") > count(data.observed, "dynamic-import")) return "preserve-occurrences";
  if (data.expected.some(({ byteStart, byteEnd }, index) =>
    byteStart !== data.observed[index]?.byteStart || byteEnd !== data.observed[index]?.byteEnd,
  )) return "use-byte-offsets";
  return "keep-current";
}

async function response(provider: CampaignProvider, request: CampaignRequest, deadlineMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => provider.propose(request, controller.signal)),
      new Promise<never>((_, reject) => { timer = setTimeout(() => {
        reject(new Error("Strategy proposal timed out."));
        controller.abort();
      }, deadlineMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function attempt(input: PreparedTask, strategy: Strategy, lane: Lane, repeat: number, provider?: CampaignProvider) {
  const card = selectStrategyEvidence(strategy.order, input.cards);
  if (!card) throw new Error("A strategy campaign task must contain evidence.");
  const prompt = promptFor(card);
  const promptBytes = Buffer.byteLength(prompt);
  if (promptBytes > maxPromptBytes) throw new Error("Strategy campaign development evidence exceeds the common prompt budget.");
  const context = {
    lane, task: input.task.id, repeat, strategySha256: strategy.sha256, evidence: card.id,
    evidenceSha256: digest(card.text), feedbackSha256: input.feedbackSha256,
    fixtureSha256: input.expectedInput, prompt, promptSha256: digest(prompt), promptBytes, attempts: 1,
  };
  const started = performance.now();
  let raw: unknown = null;
  try {
    raw = provider === undefined
      ? { action: scriptedRepair(card) }
      : await response(provider, { lane, task: input.task.id, repeat, prompt, feedbackSha256: input.feedbackSha256 }, provider.deadlineMs ?? 30_000);
    const proposalMs = performance.now() - started;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.keys(raw).length !== 1
      || !Object.hasOwn(raw, "action") || !isAction((raw as { action: unknown }).action)) {
      throw new Error("Invalid bounded strategy proposal.");
    }
    const { action } = raw as { action: Action };
    const scoreStarted = performance.now();
    const score = await input.score(action);
    return { ...context, raw, action, proposalMs, scoreMs: performance.now() - scoreStarted, score,
      status: score.eligible ? "passed" as const : score.valid ? "rejected" as const : "invalid" as const };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return { ...context, raw, proposalMs: performance.now() - started, reason,
      status: reason === "Strategy proposal timed out." ? "timeout" as const : "invalid" as const };
  }
}

type Attempt = Awaited<ReturnType<typeof attempt>>;

function outcome(row: Attempt) {
  const { task, strategySha256, feedbackSha256, fixtureSha256, promptSha256, status, raw } = row;
  const score = "score" in row ? row.score : undefined;
  const results = (cases: EvaluationReport["baseline"]) => cases.map(({ sourceEvidenceId: _evidence, ...rest }) => rest);
  return { task, strategySha256, feedbackSha256, fixtureSha256, promptSha256, status, raw, score: score && {
    ...score, baseline: results(score.baseline), candidate: results(score.candidate),
  } };
}

interface Proof {
  previousDecision: string;
  previousEvidence: string;
}

function successor(parent: Release, previous?: Proof) {
  if (parent.strategy.order === "failure-source-first") return undefined;
  const cards: Card[] = [{ id: "use-source-evidence", kind: "report", matchesFailure: false,
    text: "Compare evidence from a development failure with direct source observations." }];
  if (parent.decisionSha256 !== null) {
    if (!previous || digest(previous.previousDecision) !== parent.decisionSha256) {
      throw new Error("Previous strategy qualification does not match the installed release receipt.");
    }
    const decision = JSON.parse(previous.previousDecision) as { status: string; evidenceSha256: string; candidateStrategySha256: string };
    const evidence = JSON.parse(previous.previousEvidence) as { pair: { candidate: Attempt } };
    if (decision.status !== "ready" || decision.candidateStrategySha256 !== parent.strategy.sha256
        || decision.evidenceSha256 !== digest(previous.previousEvidence)
        || evidence.pair.candidate.evidence !== "failing-source" || evidence.pair.candidate.status !== "passed") {
      throw new Error("Prior strategy proof cannot support its successor.");
    }
    cards.push({ id: "verified-failure-evidence", kind: "source", matchesFailure: true,
      text: encode({ qualificationSha256: parent.decisionSha256, promptSha256: evidence.pair.candidate.promptSha256 }) });
  } else if (previous !== undefined) {
    throw new Error("The seed strategy has no previous qualification.");
  }
  const selected = selectStrategyEvidence(parent.strategy.order, cards);
  if (!selected) throw new Error("Missing successor strategy evidence.");
  const candidate = createStrategy(selected.id === "verified-failure-evidence" ? "failure-source-first" : "source-first");
  if (candidate.sha256 === parent.strategy.sha256) return undefined;
  return { candidate, parentReleaseId: parent.releaseId, selection: selected.id, selectionSha256: digest(selected.text) };
}

async function previousProof(directory?: string) {
  if (directory === undefined) return undefined;
  const [previousDecision, previousEvidence] = await Promise.all([
    readFile(join(directory, "decision.json"), "utf8"), readFile(join(directory, "evidence.json"), "utf8"),
  ]);
  return { previousDecision, previousEvidence };
}

async function qualify(parent: Release, trusted: Corpus, runDirectory: string, previous?: Proof) {
  const proposal = successor(parent, previous);
  if (!proposal) throw new Error("The active strategy has no further successor in this bounded campaign.");
  const index = proposal.candidate.order === "source-first" ? 0 : 1;
  const prepared = await prepareTask(trusted, trusted.manifest.qualification[index], runDirectory);
  const parentAttempt = await attempt(prepared, parent.strategy, "parent", 1);
  const candidate = await attempt(prepared, proposal.candidate, "candidate", 1);
  const status = candidate.status === "passed" && parentAttempt.status === "rejected" ? "ready" as const : "blocked" as const;
  await prepared.assertFrozen();
  const evidence = { schemaVersion: 1, mode: "fixture-qualification", corpusSha256: trusted.sha256,
    evaluatorSha256: await evaluatorIdentity(), taskPacketSha256: await snapshotDigest(prepared.location),
    proposal, previous, pair: { parent: parentAttempt, candidate }, extraction: { ...prepared.extraction } };
  const bytes = encode(evidence);
  const decision = { kind: "strategy-qualification", schemaVersion: 1, status, parentReleaseId: parent.releaseId,
    parentStrategySha256: parent.strategy.sha256, candidateStrategySha256: proposal.candidate.sha256, evidenceSha256: digest(bytes) };
  return { decision, evidence, bytes, candidate: proposal.candidate };
}

export async function qualifyStrategySuccessor(project: string, { fixtures, previous }: CampaignOptions & { previous?: string }) {
  const parent = await activeRelease(project);
  const trusted = await corpus(fixtures);
  const runDirectory = resolve(project, "runs", `strategy-qualification-${randomUUID()}`);
  const result = await qualify(parent, trusted, runDirectory, await previousProof(previous));
  await writeFile(join(runDirectory, "evidence.json"), result.bytes, { flag: "wx" });
  await writeFile(join(runDirectory, "decision.json"), encode(result.decision), { flag: "wx" });
  return { runDirectory, expectedReleaseId: parent.releaseId, candidate: result.candidate, ...result.decision };
}

export async function verifyStrategyQualification(project: string, qualificationDirectory: string, { fixtures }: CampaignOptions) {
  const parent = await activeRelease(project);
  const trusted = await corpus(fixtures);
  const receipt = await readFile(join(qualificationDirectory, "decision.json"));
  const bytes = await readFile(join(qualificationDirectory, "evidence.json"));
  const decision = JSON.parse(receipt.toString("utf8")) as Awaited<ReturnType<typeof qualify>>["decision"];
  const evidence = JSON.parse(bytes.toString("utf8")) as Awaited<ReturnType<typeof qualify>>["evidence"];
  if (decision.status !== "ready" || decision.parentReleaseId !== parent.releaseId || decision.evidenceSha256 !== digest(bytes)
      || evidence.corpusSha256 !== trusted.sha256 || evidence.evaluatorSha256 !== await evaluatorIdentity()) {
    throw new Error("Strategy qualification is stale or its evidence has changed.");
  }
  const archivedTask = evidence.pair.candidate.task;
  if (!trusted.manifest.qualification.some((task) => task.id === archivedTask)
      || await snapshotDigest(join(qualificationDirectory, archivedTask)) !== evidence.taskPacketSha256) {
    throw new Error("Archived strategy qualification evidence or fixtures have changed.");
  }
  const recheckDirectory = resolve(project, "runs", `strategy-recheck-${randomUUID()}`);
  const recheck = await qualify(parent, trusted, recheckDirectory, evidence.previous);
  const { evidenceSha256: _digest, ...deterministic } = recheck.decision;
  const { evidenceSha256: _recordedDigest, ...recorded } = decision;
  if (encode(deterministic) !== encode(recorded) || encode(recheck.evidence.proposal) !== encode(evidence.proposal)
      || encode(outcome(recheck.evidence.pair.parent)) !== encode(outcome(evidence.pair.parent))
      || encode(outcome(recheck.evidence.pair.candidate)) !== encode(outcome(evidence.pair.candidate))) {
    throw new Error("The strategy qualification did not reproduce independently.");
  }
  return { expectedReleaseId: parent.releaseId, candidate: recheck.candidate, receipt };
}

export async function runStrategyValidation(project: string, { fixtures, provider }: CampaignOptions & { provider?: CampaignProvider }) {
  const active = await activeRelease(project);
  if (active.parentReleaseId === null) throw new Error("Validation requires an active strategy with an approved parent.");
  const parent = await readStrategyRelease(project, active.parentReleaseId);
  const trusted = await corpus(fixtures);
  const deadlineMs = provider?.deadlineMs ?? 30_000;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 120_000) {
    throw new Error("Strategy validation proposal deadline is outside the supported range.");
  }
  const runDirectory = resolve(project, "runs", `strategy-validation-${randomUUID()}`);
  const strong = createStrategy("failure-source-first");
  const lanes = { active: active.strategy, parent: parent.strategy, "strong-fixed": strong } as const;
  const tasks = [];
  let failureChecks;
  const repetitions = 2;
  for (const task of trusted.manifest.validation) {
    const input = await prepareTask(trusted, task, runDirectory);
    const attempts: Attempt[] = [];
    for (let repeat = 1; repeat <= repetitions; repeat += 1) {
      const ordered = Object.entries(lanes) as [keyof typeof lanes, Strategy][];
      if (repeat % 2 === 0) ordered.reverse();
      for (const [lane, strategy] of ordered) attempts.push(await attempt(input, strategy, lane, repeat, provider));
    }
    if (!failureChecks) {
      const invalid = await attempt(input, active.strategy, "active", 0, {
        model: "invalid-control", provenance: "fixture", async propose() { return { action: "unsupported" }; },
      });
      const timeout = await attempt(input, active.strategy, "active", 0, {
        model: "timeout-control", provenance: "fixture", deadlineMs: 5,
        propose(_request, signal) { return new Promise((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })); },
      });
      failureChecks = { invalid, timeout };
    }
    await input.assertFrozen();
    tasks.push({ id: task.id, family: task.regression, fixtureSha256: input.expectedInput,
      feedbackSha256: input.feedbackSha256, attempts, extraction: { ...input.extraction },
      totals: Object.fromEntries(Object.keys(lanes).map((lane) => [lane,
        attempts.filter((row) => row.lane === lane && row.status === "passed").length,
      ])),
    });
  }
  const after = await activeRelease(project);
  if (after.releaseId !== active.releaseId) throw new Error("Active strategy changed during matched validation.");
  const compare = (against: "parent" | "strong-fixed") => {
    const differences = tasks.map(({ totals }) => totals.active - totals[against]);
    return { comparedWith: against, wins: differences.filter((n) => n > 0).length,
      ties: differences.filter((n) => n === 0).length, losses: differences.filter((n) => n < 0).length,
      netAccepted: differences.reduce((a, b) => a + b, 0),
      showsAdvantage: differences.some((n) => n > 0) && differences.every((n) => n >= 0) };
  };
  const observedStrongComparison = compare("strong-fixed");
  const identicalStrongPolicy = active.strategy.sha256 === strong.sha256;
  const strongComparison = { ...observedStrongComparison, identicalPolicy: identicalStrongPolicy,
    showsAdvantage: !identicalStrongPolicy && observedStrongComparison.showsAdvantage };
  const report = { schemaVersion: 1, mode: provider ? "external" : "scripted-fixture", runDirectory,
    proposer: provider ? { model: provider.model, provenance: provider.provenance } : null,
    scope: "Independent synthetic JavaScript microprojects; fixture decisions qualify mechanics only.",
    active, parent, strongFixed: strong, evaluatorSha256: await evaluatorIdentity(), corpusSha256: trusted.sha256,
    budget: { repetitionsPerTask: repetitions, maxPromptBytes, attemptsPerArmPerRepetition: 1, deadlineMs },
    attempts: tasks.length * repetitions * Object.keys(lanes).length,
    tasks, causalComparison: compare("parent"), strongComparison,
    failureChecks, activeUnchanged: true,
    efficacy: provider && strongComparison.showsAdvantage ? "observed-advantage" : "not-established" };
  await writeFile(join(runDirectory, "report.json"), encode(report), { flag: "wx" });
  return report;
}
