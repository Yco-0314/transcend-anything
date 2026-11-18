import { collectionEditKinds, type CollectionEditKind } from "./javascript-source.ts";
import { capturedArtifactSource, digestPattern, inputIdentity, sameImprovementCohort, type CohortInput } from "./improvement-identity.ts";
import { readImprovementStore, readImprovementStoreState } from "./improvement-store.ts";

export const collectionMethod = "corrected-collection-windows-v1";
type TrainingSource = { objectId: string; snapshot: string };
type KindScore = { kind: CollectionEditKind; successes: number; attempts: number };
export type CollectionTraining = { sources: TrainingSource[]; ranking: KindScore[]; excludedSearches: number };
export type CollectionSearch = { feedbackSha256: string; caseCount: number; edits: CollectionEditKind[]; training?: CollectionTraining };
type Example = { inputSha256: string; expected?: unknown };
type Attempt = { artifactSha256: string; casesPassed: number; valid: boolean };

export function collectionFeedbackDigest(examples: readonly Example[]) {
  const corrections = examples.map(({ inputSha256, expected }) => inputIdentity([inputSha256, expected]));
  return inputIdentity([...new Set(corrections)].sort());
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const sourceRef = /^([a-z][a-z0-9-]{0,62})(?:@([a-f0-9]{40}|[a-f0-9]{64}))?$/u;
const isKind = (value: unknown): value is CollectionEditKind => collectionEditKinds.some((kind) => kind === value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function validateCollectionSearch(search: unknown, archivedFailure = false) {
  if (!record(search) || (!Object.hasOwn(search, "collection") && search.method !== collectionMethod)) return;
  const data = search.collection;
  if (search.method !== collectionMethod || !record(data) || typeof data.feedbackSha256 !== "string"
      || !digestPattern.test(data.feedbackSha256) || !count(data.caseCount) || data.caseCount < 1 || data.caseCount > 100
      || !Array.isArray(data.edits) || !data.edits.every(isKind) || !Array.isArray(search.attempts)
      || !count(search.budget) || search.budget < 1 || search.budget > 10 || !data.edits.length
      || data.edits.length !== search.attempts.length || data.edits.length > search.budget) throw new Error("Invalid collection search evidence.");
  if (archivedFailure && (typeof search.id !== "string" || !search.id.length || typeof search.parent !== "string"
      || !search.parent.length || search.status !== "no-candidate" || !Array.isArray(search.developmentRuns)
      || search.developmentRuns.length < data.caseCount || search.developmentRuns.length > 100
      || !search.developmentRuns.every(id => typeof id === "string" && id.length > 0)
      || new Set(search.developmentRuns).size !== search.developmentRuns.length)) throw new Error("Invalid archived collection search.");
  const artifacts = new Set<string>();
  for (const attempt of search.attempts) {
    if (!record(attempt) || typeof attempt.artifactSha256 !== "string" || !digestPattern.test(attempt.artifactSha256)
      || artifacts.has(attempt.artifactSha256) || typeof attempt.elapsedMs !== "number" || !Number.isFinite(attempt.elapsedMs) || attempt.elapsedMs < 0
      || typeof attempt.valid !== "boolean" || !count(attempt.casesPassed) || attempt.casesPassed > data.caseCount
      || ((!attempt.valid || archivedFailure) && attempt.casesPassed !== 0)) throw new Error("Invalid collection search attempt.");
    artifacts.add(attempt.artifactSha256);
  }
  if (data.training !== undefined) validateCollectionTraining(data.training);
}

export function validateCollectionTraining(training: unknown) {
  if (!record(training) || !Array.isArray(training.sources) || training.sources.length < 1 || training.sources.length > 32
    || !training.sources.every((s) => record(s) && typeof s.objectId === "string" && sourceRef.exec(s.objectId)?.[1] === s.objectId
      && typeof s.snapshot === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(s.snapshot))
    || new Set(training.sources.map((s) => s.objectId)).size !== training.sources.length
    || !count(training.excludedSearches) || !Array.isArray(training.ranking) || training.ranking.length !== collectionEditKinds.length
    || !training.ranking.every((s) => record(s) && isKind(s.kind) && count(s.attempts) && count(s.successes) && s.successes <= s.attempts)
    || new Set(training.ranking.map((s) => s.kind)).size !== collectionEditKinds.length) throw new Error("Invalid collection search training.");
}

export async function learnCollectionSearch(workspace: string, refs: readonly string[], reserved: readonly CohortInput[],
  defaultOrder: readonly CollectionEditKind[] = collectionEditKinds): Promise<CollectionTraining> {
  if (refs.length < 1 || refs.length > 32) throw new Error("Choose 1–32 coding object snapshots for search training.");
  const improvement: typeof import("./improvement.ts") = await import("./improvement.ts");
  const sources: TrainingSource[] = [];
  const ranking = defaultOrder.map((kind) => ({ kind, successes: 0, attempts: 0 }));
  const votes = new Map<string, boolean>();
  let excludedSearches = 0;
  for (const ref of refs) {
    const match = sourceRef.exec(ref);
    if (!match || sources.some((s) => s.objectId === match[1])) throw new Error("Invalid or repeated collection training source.");
    const [, objectId, pinned] = match;
    const snapshot = pinned ? { id: pinned, state: await readImprovementStoreState(workspace, pinned) } : await readImprovementStore(workspace, objectId);
    if (!snapshot) throw new Error("Collection training object is unavailable: " + objectId);
    improvement.validateLedger(snapshot.state, objectId);
    const state = snapshot.state;
    if (state.domain !== "coding") throw new Error("Collection training requires coding objects.");
    sources.push({ objectId, snapshot: snapshot.id });
    const runs = new Map(state.runs.map((r) => [r.id, r]));
    const parents = new Map(state.releases.map((r) => [r.id, r]));
    const invalid = new Set(state.invalidatedTrials);
    const withdrawn = new Set(state.withdrawals?.map((r) => r.releaseId));
    const searches = [...state.searches, ...state.trials.flatMap((trial) => trial.search ? [{ ...trial.search,
      id: trial.id, parent: trial.parent, developmentRuns: trial.developmentRuns }] : [])];
    for (const search of searches) {
      const meta = search.collection;
      if (!meta) continue;
      const parent = parents.get(search.parent);
      if (!parent || invalid.has(search.id) || withdrawn.has(parent.id) || search.developmentRuns.length > 100
        || new Set(search.developmentRuns).size !== search.developmentRuns.length) { excludedSearches++; continue; }
      const examples = [];
      const independent = new Set<string>();
      const scoreCases: CohortInput[] = [];
      for (const id of search.developmentRuns) {
        const run = runs.get(id);
        const feedback = run?.corrections?.at(-1) ?? run?.observation;
        if (!run || !feedback || !Object.hasOwn(feedback, "expected") || improvement.exactFeedbackConflict(state, run, feedback)) break;
        const arm = parent.trialId !== null && run.trialId === parent.trialId ? feedback.candidate :
          run.releaseId === parent.id ? feedback.baseline : undefined;
        if (!arm || (arm.accepted && arm.protectedPass) || reserved.some((item) => sameImprovementCohort(item, run, "coding"))) break;
        examples.push({ inputSha256: run.inputSha256, expected: feedback.expected });
        const captured = capturedArtifactSource(run.input);
        const source = captured?.moduleImage ?? run.provenance?.artifactSha256 ?? captured?.file;
        independent.add(inputIdentity([source ? "artifact" : "input", source ?? run.inputSha256, feedback.expected]));
        if (!scoreCases.some((item) => sameImprovementCohort(item, run, "coding"))) scoreCases.push(run);
      }
      if (examples.length !== search.developmentRuns.length || scoreCases.length !== meta.caseCount
        || collectionFeedbackDigest(examples) !== meta.feedbackSha256) {
        excludedSearches++; continue;
      }
      const parentSha = inputIdentity(parent.artifact);
      // Authenticate the original input envelope above, and count the underlying corrected material once across copies.
      const cohort = inputIdentity([...independent].sort());
      for (const [index, attempt] of (search.attempts as Attempt[]).entries()) {
        const kind = meta.edits[index];
        const key = [parentSha, cohort, kind, attempt.artifactSha256].join("/");
        const passed = attempt.valid && attempt.casesPassed === meta.caseCount;
        if (votes.has(key) && votes.get(key) !== passed) throw new Error("Repeated collection evidence has inconsistent outcomes.");
        if (!votes.has(key)) {
          votes.set(key, passed);
          const row = ranking.find((r) => r.kind === kind)!;
          row.attempts++;
          if (passed) row.successes++;
        }
      }
    }
  }
  // Equal scores retain the editor's normal order; unseen classes start at 1/2.
  ranking.sort((a, b) => (b.successes + 1) / (b.attempts + 2) - (a.successes + 1) / (a.attempts + 2));
  return { sources, ranking, excludedSearches };
}
