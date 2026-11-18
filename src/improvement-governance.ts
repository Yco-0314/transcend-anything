import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { executeImprovement } from "./improvement-domains.ts";
import {
  assertImprovementReleaseRunnable, evaluatorIdentity, governanceObjectId, makeObservation, parseCases,
  prepareImprovementRequalification, qualifyImprovementRelease,
  readImprovementLedger, validateLedger, withdrawn, type Ledger, type Release, type SuiteCase,
} from "./improvement.ts";
import { listImprovementObjects, readImprovementStore, writeImprovementStores } from "./improvement-store.ts";
import { improvementCohorts, type CohortInput } from "./improvement-identity.ts";
import { pausePendingRollout } from "./improvement-rollout-state.ts";

type Member = { objectId: string; parent: string; release: string };
type Round = { id: string; group: string; members: Member[]; cases: SuiteCase[]; evaluator: string;
  comparison: { id: string; baseline: boolean; candidate: boolean; protected: boolean }[];
  parentSuspension?: Suspension; requalifiedEvaluator?: string; linkageInputs?: Record<string, unknown[]> };
type AuditEvent = { id: string; type: "blocked" | "promote" | "rollback" | "restore" | "correction";
  group?: string; round?: string; details?: unknown };
type Suspension = { group: string; correction: string; members: { objectId: string; releaseId: string }[] };
type Governance = { version: 1; kind: "improvement-governance"; rounds: Round[]; events: AuditEvent[]; suspended?: Suspension[] };
type Snapshot = Awaited<ReturnType<typeof readImprovementLedger>>;
type Stage = { state: Ledger; release: Release };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function named(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,62}$/u.test(value) && value !== governanceObjectId;
}

async function governance(workspace: string) {
  const stored = await readImprovementStore(workspace, governanceObjectId);
  if (!stored) return { id: undefined, state: { version: 1, kind: "improvement-governance", rounds: [], events: [] } as Governance };
  const { id, state } = stored;
  return { id, state: parseGovernance(state) };
}

function parseGovernance(state: unknown): Governance {
  if (!object(state) || state.version !== 1 || state.kind !== "improvement-governance"
      || !Array.isArray(state.rounds) || !Array.isArray(state.events)
      || (state.suspended !== undefined && !Array.isArray(state.suspended))) {
    throw new Error("Invalid workspace improvement governance ledger.");
  }
  return state as unknown as Governance;
}

function releaseFor(state: Ledger, id: string) {
  const release = state.releases.find((entry) => entry.id === id);
  if (!release) throw new Error("The governed release is missing.");
  return release;
}

async function snapshots(workspace: string, objectIds: string[]) {
  return new Map(await Promise.all(objectIds.map(async (id) => [id, await readImprovementLedger(workspace, id)] as const)));
}

async function commit(workspace: string, control: Awaited<ReturnType<typeof governance>>, objects: Map<string, Snapshot>, changed: Set<string>) {
  const writes = [{ objectId: governanceObjectId, previous: control.id, state: control.state as unknown },
    ...Array.from(changed, (id) => ({ objectId: id, previous: objects.get(id)!.id, state: objects.get(id)!.state }))];
  const verifies = Array.from(objects, ([objectId, { id }]) => ({ objectId, previous: id }))
    .filter(({ objectId }) => !changed.has(objectId));
  return writeImprovementStores(workspace, writes, verifies);
}

async function pipeline(stages: Stage[], input: unknown, signal: AbortSignal,
  onInput?: (stage: Stage, input: unknown, index: number) => void,
) {
  let result = input;
  for (const [index, stage] of stages.entries()) {
    onInput?.(stage, result, index);
    result = await executeImprovement(stage.state.domain, stage.release.artifact, result, { signal });
  }
  return result;
}

async function compare(baseline: Stage[], candidate: Stage[], cases: SuiteCase[], inherited?: SuiteCase[], priorRounds: Round[] = []) {
  const signal = AbortSignal.timeout(45_000);
  const reserved: CohortInput[][] = candidate.map(({ state, release }) => {
    const development = new Set(state.trials.find(({ id }) => id === release.trialId)?.developmentRuns);
    return [...state.cases, ...state.runs.filter(({ id }) => development.has(id))];
  });
  // Preserve actual inputs of both arms at downstream linkage stages. Distinct pipeline
  // requests can produce the same detail records after an upstream transformation.
  const linkageInputs: Record<string, unknown[]> = Object.create(null);
  const cohorts = candidate.map(({ state, release }, index) => {
    const artifacts = [baseline[index].release.artifact, release.artifact];
    if (index > 0 && state.domain === "record-linkage") {
      linkageInputs[state.objectId] = [];
      for (const round of priorRounds) {
        const inputs = round.linkageInputs?.[state.objectId];
        if (!Array.isArray(inputs) || !inputs.length) throw new Error("Missing historical downstream record-linkage sources.");
        for (const input of inputs) reserved[index].push({ input });
        const member = round.members[index];
        artifacts.push(releaseFor(state, member.parent).artifact, releaseFor(state, member.release).artifact);
      }
    }
    return improvementCohorts(state.domain, artifacts);
  });
  const results = [];
  for (const test of cases) {
    const { id, input, expected, protected: guard } = test;
    const observed = new Map<number, CohortInput[]>();
    const inputCheck = (stage: Stage, value: unknown, index: number) => {
      const cohort = index === 0 ? test : { input: value };
      if (inherited && (!cohorts[index].identified(cohort) || reserved[index].some((entry) => cohorts[index].overlap(entry, cohort)))) {
        throw new Error("Group qualification inputs must be independent at every stage in both arms.");
      }
      if (linkageInputs[stage.state.objectId]) {
        const entries = observed.get(index) ?? [];
        if (!entries.some(entry => isDeepStrictEqual(entry.input, value))) entries.push(cohort);
        observed.set(index, entries);
      }
    };
    const before = await pipeline(baseline, input, signal, inputCheck);
    const after = await pipeline(candidate, input, signal, inputCheck);
    for (const [index, entries] of observed) {
      reserved[index].push(...entries);
      linkageInputs[candidate[index].state.objectId].push(...entries.map(entry => entry.input));
    }
    results.push({ id, baseline: isDeepStrictEqual(before, expected), candidate: isDeepStrictEqual(after, expected), protected: guard === true });
  }
  for (const repair of inherited ?? []) {
    const output = await pipeline(candidate, repair.input, signal);
    if (!isDeepStrictEqual(output, repair.expected)) {
      throw new Error("Candidate group regresses an approved historical pipeline result.");
    }
  }
  return { comparison: results, ...(Object.keys(linkageInputs).length ? { linkageInputs: { ...linkageInputs } } : {}) };
}

function approvedCases(rounds: Round[], stages: Stage[]) {
  const cases: SuiteCase[] = [];
  let active = rounds.findLast((round) => round.members.every(({ release }, index) => stages[index].release.id === release));
  while (active) {
    for (const entry of active.cases) {
      if (active.comparison.some(({ id, candidate }) => candidate && id === entry.id)) cases.push(entry);
    }
    const parents = active.members.map(({ parent }) => parent);
    active = rounds.slice(0, rounds.indexOf(active)).findLast((round) => round.members.every(({ release }, index) => parents[index] === release));
  }
  return cases;
}

function groupRounds(state: Governance, group: string) {
  const rounds = state.rounds.filter((entry) => entry.group === group);
  if (rounds.length === 0) throw new Error("Unknown improvement group.");
  return rounds;
}

function matchGroup(rounds: Round[], records: Map<string, Snapshot>) {
  const matches = (round: Round, which: "parent" | "release") =>
    round.members.every((entry) => records.get(entry.objectId)?.state.active === entry[which]);
  const active = rounds.findLast((round) => matches(round, "release"));
  if (active) return { active, ids: active.members, which: "release" as const };
  const baseline = rounds.find((round) => !round.parentSuspension && matches(round, "parent"));
  if (baseline) return { active: null, ids: baseline.members, which: "parent" as const };
}

function currentGroup(rounds: Round[], records: Map<string, Snapshot>) {
  const match = matchGroup(rounds, records);
  if (match) return match;
  throw new Error("The active objects do not match an approved group combination.");
}

function validateSuspendedFallback(suspension: Suspension, group: string, ids: string[], records: Map<string, Snapshot>) {
  if (suspension.group !== group || typeof suspension.correction !== "string" || !Array.isArray(suspension.members)
      || !isDeepStrictEqual(suspension.members, ids.map((objectId) => ({ objectId, releaseId: records.get(objectId)?.state.active })))) {
    throw new Error("The suspended group no longer matches its recorded fallback.");
  }
}

function checkNotSuspended(control: Governance, group: string) {
  if (control.suspended?.some((entry) => entry.group === group)) {
    throw new Error("This improvement group is suspended and requires a newly qualified combination.");
  }
}

export async function promoteImprovementGroup(workspace: string, input: unknown) {
  if (!object(input) || !named(input.group) || !Array.isArray(input.members)
      || input.members.length < 2 || input.members.length > 8
      || input.members.some((member) => !object(member) || !named(member.objectId) || typeof member.trialId !== "string")) {
    throw new Error("Group promotion needs an ID and two to eight ordered object trials.");
  }
  const group = input.group;
  const members = input.members as { objectId: string; trialId: string }[];
  const ids = members.map(({ objectId }) => objectId);
  if (new Set(ids).size !== ids.length) throw new Error("An improvement group must contain distinct objects.");
  const cases = parseCases(input.cases);
  const control = await governance(workspace);
  for (const round of control.state.rounds) {
    if (round.group === group && !isDeepStrictEqual(ids, round.members.map(({ objectId }) => objectId))) {
      throw new Error("An existing group must preserve its ordered member objects.");
    }
    if (round.group !== group && round.members.some(({ objectId }) => ids.includes(objectId))) {
      throw new Error("These objects already belong to another improvement group.");
    }
  }
  const records = await snapshots(workspace, ids);
  const ownRounds = control.state.rounds.filter((entry) => entry.group === group);
  const reserved = ownRounds.flatMap((entry) => entry.cases);
  const first = records.get(ids[0])!.state;
  const candidate = first.trials.find(({ id }) => id === members[0].trialId);
  const source = improvementCohorts(first.domain, [...first.releases.map(release => release.artifact), ...(candidate ? [candidate.artifact] : [])]);
  for (const entry of cases) {
    if (!source.identified(entry) || reserved.some((other) => source.overlap(other, entry))) {
      throw new Error("Group qualification requires fresh pipeline holdouts.");
    }
    reserved.push(entry);
  }
  const suspension = control.state.suspended?.find((entry) => entry.group === group);
  if (suspension) validateSuspendedFallback(suspension, group, ids, records);
  else if (ownRounds.length > 0) currentGroup(ownRounds, records);
  const round = randomUUID();
  const prepared = await Promise.all(members.map(async ({ objectId, trialId }) => {
    const { state } = records.get(objectId)!;
    const before = releaseFor(state, state.active);
    const result = await qualifyImprovementRelease(state, trialId, { id: group, round });
    return { state, before, result };
  }));
  let verification;
  try {
    const baseline = prepared.map(({ state, before }) => ({ state, release: before }));
    verification = await compare(baseline, prepared.map(({ state, result }) => ({ state, release: result })), cases,
      approvedCases(ownRounds, baseline), ownRounds);
  } catch (error) {
    const details = (error instanceof Error ? error.message : String(error)).slice(0, 2048);
    control.state.events.push({ id: round, type: "blocked", group, details });
    await commit(workspace, control, records, new Set());
    return { id: round, group, status: "invalid" as const, details };
  }
  const { comparison } = verification;
  const allowed = comparison.some((entry) => !entry.baseline && entry.candidate)
    && !comparison.some((entry) => !entry.candidate && (entry.baseline || entry.protected));
  if (!allowed) {
    control.state.events.push({ id: round, type: "blocked", group, details: comparison });
    await commit(workspace, control, records, new Set());
    return { id: round, group, status: "blocked" as const, comparison };
  }
  const receipt = { id: round, group, members: prepared.map(({ state, result }) => ({
    objectId: state.objectId, parent: result.parent!, release: result.id,
  })), ...verification, cases, evaluator: await evaluatorIdentity(), ...(suspension ? { parentSuspension: suspension } : {}) };
  for (const { state, result } of prepared) {
    state.releases.push(result);
    state.active = result.id;
  }
  control.state.rounds.push(receipt);
  if (suspension) control.state.suspended = control.state.suspended!.filter((entry) => entry.group !== group);
  control.state.events.push({ id: randomUUID(), type: "promote", group, round });
  const ledgers = await commit(workspace, control, records, new Set(ids));
  return { ...receipt, status: "ready" as const, ledgers };
}

export async function runImprovementGroup(workspace: string, group: string, input: unknown) {
  const control = await governance(workspace);
  checkNotSuspended(control.state, group);
  const rounds = groupRounds(control.state, group);
  const records = await snapshots(workspace, rounds[0].members.map(({ objectId }) => objectId));
  const selected = currentGroup(rounds, records);
  const stages = selected.ids.map((entry) => {
    const state = records.get(entry.objectId)!.state;
    return { state, release: releaseFor(state, entry[selected.which]) };
  });
  await Promise.all(stages.map(({ state, release }) => assertImprovementReleaseRunnable(state, release)));
  const output = await pipeline(stages, input, AbortSignal.timeout(45_000));
  return { group, round: selected.active?.id ?? null, members: stages.map(({ state, release }) =>
    ({ objectId: state.objectId, releaseId: release.id })), output };
}

export async function switchImprovementGroup(workspace: string, group: string, target?: string) {
  const control = await governance(workspace);
  const rounds = groupRounds(control.state, group);
  const ids = rounds[0].members.map(({ objectId }) => objectId);
  const records = await snapshots(workspace, ids);
  const suspension = control.state.suspended?.find((entry) => entry.group === group);
  if (suspension) validateSuspendedFallback(suspension, group, ids, records);
  const round = target === undefined
    ? (suspension ? null : currentGroup(rounds, records).active) : rounds.find(({ id }) => id === target);
  if (suspension && (!round || !isDeepStrictEqual(round.parentSuspension, suspension))) {
    throw new Error("This improvement group is suspended and requires a newly qualified combination.");
  }
  if (!round) throw new Error("Group rollback or restoration requires an approved group round.");
  const isRestore = target !== undefined;
  const to = isRestore ? "release" : "parent";
  if (round.members.some(({ objectId, ...entry }) => withdrawn(records.get(objectId)!.state, entry[to]))) {
    throw new Error("A withdrawn group release cannot be restored.");
  }
  if (isRestore && round.members.some(({ objectId, parent }) => records.get(objectId)!.state.active !== parent)) {
    throw new Error("Group restoration requires its original combination of parents.");
  }
  if (isRestore && (round.requalifiedEvaluator ?? round.evaluator) !== await evaluatorIdentity()) {
    throw new Error("Group restoration requires the evaluator that qualified the group.");
  }
  if (isRestore || !round.parentSuspension) {
    await Promise.all(round.members.map(({ objectId, ...entry }) => {
      const { state } = records.get(objectId)!;
      return assertImprovementReleaseRunnable(state, releaseFor(state, entry[to]));
    }));
  }
  for (const { objectId, ...entry } of round.members) {
    const { state } = records.get(objectId)!;
    pausePendingRollout(state);
    state.active = entry[to];
  }
  if (suspension) control.state.suspended = control.state.suspended!.filter((entry) => entry.group !== group);
  if (!isRestore && round.parentSuspension) {
    control.state.suspended = [...(control.state.suspended ?? []), round.parentSuspension];
  }
  control.state.events.push({ id: randomUUID(), type: isRestore ? "restore" : "rollback", group, round: round.id });
  const ledgers = await commit(workspace, control, records, new Set(ids));
  return { group, round: round.id, members: round.members.map(({ objectId, ...entry }) =>
    ({ objectId, releaseId: entry[to] })), ledgers };
}

export async function requalifyImprovementGroup(workspace: string, group: string, target?: string) {
  const control = await governance(workspace);
  const rounds = groupRounds(control.state, group);
  const ids = rounds[0].members.map(({ objectId }) => objectId);
  const records = await snapshots(workspace, ids);
  if (target === undefined) checkNotSuspended(control.state, group);
  const round = target === undefined
    ? currentGroup(rounds, records).active
    : rounds.find(({ id }) => id === target);
  if (!round) throw new Error("Group requalification requires an approved group round.");
  const stages = (which: "parent" | "release") => round.members.map((entry) => {
    const { state } = records.get(entry.objectId)!;
    return { state, release: releaseFor(state, entry[which]) };
  });
  const parents = stages("parent");
  const releases = stages("release");
  const stagesToQualify = [...parents, ...releases];
  const qualifications = await Promise.all(stagesToQualify.map(({ state, release }) =>
    prepareImprovementRequalification(state, release)));
  const verification = await compare(parents, releases, round.cases);
  if (!isDeepStrictEqual(verification.comparison, round.comparison) || !isDeepStrictEqual(verification.linkageInputs, round.linkageInputs)) {
    throw new Error("Archived group qualification did not reproduce.");
  }
  const evaluator = await evaluatorIdentity();
  for (const [index, { state }] of stagesToQualify.entries()) {
    const qualification = qualifications[index];
    if (!state.requalifications?.includes(qualification)) (state.requalifications ??= []).push(qualification);
  }
  round.requalifiedEvaluator = evaluator;
  const ledgers = await commit(workspace, control, records, new Set(ids));
  return { group, round: round.id, evaluator, qualifications, ledgers };
}

export async function correctImprovementFeedback(workspace: string, objectId: string, runId: string, replacement: unknown) {
  if (!named(objectId)) throw new Error("Invalid improvement object ID.");
  // The governance snapshot fences new group combinations while the affected graph is traversed.
  const control = await governance(workspace);
  const ids = (await listImprovementObjects(workspace)).filter((id) => id !== governanceObjectId);
  const records = await snapshots(workspace, ids);
  const owner = records.get(objectId)?.state;
  const run = owner?.runs.find((entry) => entry.id === runId);
  if (!owner || !run?.observation) throw new Error("Correcting feedback requires an archived observed run.");
  const correction = makeObservation(run, replacement, owner);
  const prior = run.corrections?.at(-1) ?? run.observation;
  const comparable = ({ baseline, candidate, expected, withdrawExpected }: typeof correction) => ({ baseline, candidate, expected, withdrawExpected });
  if (isDeepStrictEqual(comparable(prior), comparable(correction))) throw new Error("Correction does not change the verdict or expected output.");
  (run.corrections ??= []).push(correction);

  const correctionId = randomUUID();
  const disqualified = owner.trials.filter(({ developmentRuns }) => developmentRuns.includes(runId)).map(({ id }) => id);
  owner.invalidatedTrials = Array.from(new Set([...(owner.invalidatedTrials ?? []), ...disqualified]));
  const releases = new Map(Array.from(records.values()).flatMap(({ state }) =>
    state.releases.map((release) => [release.id, { state, release }] as const)));
  const reasons = new Map<string, string>();
  function mark(id: string, reason: string) {
    if (!releases.has(id)) throw new Error("A governed release is missing from the workspace.");
    if (!reasons.has(id)) reasons.set(id, reason);
  }
  for (const release of owner.releases) {
    if (release.trialId && (disqualified.includes(release.trialId)
      || release.qualificationRuns?.includes(runId)
      || (release.qualificationRuns === undefined && release.trialId === run.trialId))) mark(release.id, "corrected feedback");
  }
  let scanned = 0;
  while (scanned < reasons.size) {
    scanned = reasons.size;
    for (const { state, release } of releases.values()) {
      if (release.parent && reasons.has(release.parent)) mark(release.id, "withdrawn parent");
      if (reasons.has(release.id) && release.group && !control.state.rounds.some(({ id }) => id === release.group!.round)) {
        throw new Error("A governed group requires the workspace governance ledger before correction.");
      }
    }
    for (const round of control.state.rounds) {
      if (round.members.some(({ release }) => reasons.has(release))) {
        for (const { release } of round.members) mark(release, "withdrawn group member");
      }
    }
  }
  const changed = new Set([objectId]);
  const withdrawals = [];
  for (const [id, reason] of reasons) {
    const { state } = releases.get(id)!;
    if (withdrawn(state, id)) continue;
    (state.withdrawals ??= []).push({ releaseId: id, correction: correctionId, reason });
    withdrawals.push({ objectId: state.objectId, releaseId: id, reason });
    changed.add(state.objectId);
  }
  const reactivated = [];
  for (const id of changed) {
    const { state } = records.get(id)!;
    let release = releaseFor(state, state.active);
    while (withdrawn(state, release.id)) {
      if (release.parent === null) throw new Error("A governed object has no safe ancestor.");
      release = releaseFor(state, release.parent);
    }
    if (state.active !== release.id) {
      pausePendingRollout(state);
      state.active = release.id;
      reactivated.push({ objectId: id, releaseId: release.id });
    }
  }
  const suspended: Suspension[] = [];
  for (const group of new Set(control.state.rounds.map((round) => round.group))) {
    const rounds = groupRounds(control.state, group);
    const ids = rounds[0].members.map(({ objectId }) => objectId);
    if (ids.some((id) => changed.has(id)) && !matchGroup(rounds, records)) {
      suspended.push({ group, correction: correctionId,
        members: ids.map((objectId) => ({ objectId, releaseId: records.get(objectId)!.state.active })) });
    }
  }
  if (suspended.length) {
    const names = new Set(suspended.map(({ group }) => group));
    control.state.suspended = [...(control.state.suspended ?? []).filter(({ group }) => !names.has(group)), ...suspended];
  }
  control.state.events.push({ id: correctionId, type: "correction", details: { objectId, runId, withdrawals, reactivated, suspended } });
  const ledgers = await commit(workspace, control, records, changed);
  return { id: correctionId, objectId, runId, correction, withdrawn: withdrawals, reactivated, suspended, ledgers };
}

export function validateRestoredWorkspace(states: ReadonlyMap<string, unknown>) {
  const control = states.has(governanceObjectId) ? parseGovernance(states.get(governanceObjectId)) : undefined;
  const groups = control?.rounds ?? [];
  const identifiers = new Set<string>();
  for (const round of groups) {
    if (typeof round.id !== "string" || identifiers.has(round.id) || !named(round.group)
        || !Array.isArray(round.members) || round.members.length < 2 || round.members.length > 8
        || new Set(round.members.map(({ objectId }) => objectId)).size !== round.members.length) {
      throw new Error("Invalid restored improvement group.");
    }
    parseCases(round.cases);
    identifiers.add(round.id);
  }
  const records = new Map<string, Snapshot>();
  for (const [id, state] of states) {
    if (id === governanceObjectId) continue;
    validateLedger(state, id);
    for (const release of state.releases) {
      if (release.group && !groups.some((round) => round.group === release.group!.id && round.id === release.group!.round
          && round.members.some((member) => member.objectId === id && member.release === release.id && member.parent === release.parent))) {
        throw new Error("Restored object release is missing its matching group receipt.");
      }
    }
    records.set(id, { id: "", state });
  }
  for (const round of groups) {
    for (const member of round.members) {
      const record = records.get(member.objectId);
      const release = record && releaseFor(record.state, member.release);
      if (!release || release.group?.round !== round.id || release.group?.id !== round.group || release.parent !== member.parent) {
        throw new Error("Restored improvement group is missing an approved member release.");
      }
    }
  }
  const groupNames = new Set(groups.map(({ group }) => group));
  const suspensions = new Map<string, Suspension>();
  for (const suspension of control?.suspended ?? []) {
    if (!groupNames.has(suspension.group) || suspensions.has(suspension.group)
        || !control!.events.some(({ id, type }) => id === suspension.correction && type === "correction")) {
      throw new Error("A restored suspension requires a matching correction and group.");
    }
    suspensions.set(suspension.group, suspension);
  }
  for (const group of groupNames) {
    const rounds = groupRounds(control!, group);
    const suspension = suspensions.get(group);
    if (suspension) validateSuspendedFallback(suspension, group, rounds[0].members.map(({ objectId }) => objectId), records);
    else currentGroup(rounds, records);
  }
}
