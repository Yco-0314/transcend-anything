import { digestImprovement as sha } from "./improvement-store.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";
import { digest, maxSeen, shape, type Assessment, type History, type Intake, type Review } from "./learned-rule-input.ts";

export type Exposure = [string, string, string]; // ID digest, cohort digest, original prediction digest.
export type Lineage = { parentFitSha256: string | null; predictionsSha256: string | null; reviewsSha256: string | null; outstanding: Exposure[] };
export const newLineage = (): Lineage => ({ parentFitSha256: null, predictionsSha256: null, reviewsSha256: null, outstanding: [] });

export function checkedLineage(raw: Buffer): Lineage {
  const o = shape(decodeUniqueJson(raw, "rule lineage"), ["schemaVersion", "parentFitSha256", "predictionsSha256", "reviewsSha256", "outstanding"]);
  if (o.schemaVersion !== 1 || !Array.isArray(o.outstanding) || o.outstanding.length > maxSeen) throw new Error("Invalid rule lineage.");
  if (o.parentFitSha256 === null) {
    if (o.predictionsSha256 !== null || o.reviewsSha256 !== null || o.outstanding.length) throw new Error("Invalid root lineage.");
    return newLineage();
  }
  const outstanding: Exposure[] = [];
  for (const item of o.outstanding) {
    if (!Array.isArray(item) || item.length !== 3) throw new Error("Invalid exposure in rule lineage.");
    const id = digest(item[0]);
    if (outstanding.length && id <= outstanding.at(-1)[0]) throw new Error("Invalid rule lineage order.");
    outstanding.push([id, digest(item[1]), digest(item[2])]);
  }
  return { parentFitSha256: digest(o.parentFitSha256), predictionsSha256: digest(o.predictionsSha256), reviewsSha256: digest(o.reviewsSha256), outstanding };
}

function complete(r: Review) {
  return r.baseline.passed !== null && r.baseline.cost !== null && r.alternative.passed !== null && r.alternative.cost !== null;
}

export function exposures(history: History[], lineage: Lineage) {
  const previous = new Map(history.map(r => [sha(r.id),r]));
  const ids = new Set(previous.keys()), cohorts = new Set(history.map(r => r.cohortSha256));
  let incomplete = 0;
  for (const [id, cohort] of lineage.outstanding) {
    const reviewed = previous.get(id);
    if (reviewed) {
      if (reviewed.cohortSha256 !== cohort || complete(reviewed)) throw new Error("Outstanding review conflicts with frozen history.");
      incomplete++;
    } else {
      if (cohorts.has(cohort)) throw new Error("Repeated cohort in frozen exposures.");
      ids.add(id);
      cohorts.add(cohort);
    }
  }
  if (ids.size > maxSeen) throw new Error("Too many cumulative learned rule exposures.");
  return { ids, cohorts, incomplete, unreviewed: ids.size - history.length };
}

const unknown: Assessment = { passed: null, cost: null };
function supplement(current: Assessment, incoming: Assessment): Assessment {
  if ((current.passed !== null && incoming.passed !== null && current.passed !== incoming.passed)
      || (current.cost !== null && incoming.cost !== null && current.cost !== incoming.cost)) {
    throw new Error("Late review conflicts with an existing verdict or cost.");
  }
  return { passed: current.passed ?? incoming.passed, cost: current.cost ?? incoming.cost };
}

export function applyReviews(history: History[], lineage: Lineage, cases: Intake[], reviews: Review[], packetSha: string, late: boolean) {
  if (late && !reviews.length) throw new Error("Late review requires new evidence.");
  const rows = [...history];
  const positions = new Map(history.map((r,i) => [r.id,i]));
  const byId = new Map(reviews.map(r => [r.id,r]));
  const pending = new Map(lineage.outstanding.map(entry => [entry[0],entry]));
  const reviewed: History[] = [];
  for (const c of cases) {
    const review = byId.get(c.id);
    if (late && !review) continue;
    const key = sha(c.id);
    if (late) {
      const proof = pending.get(key);
      if (!proof || proof[1] !== c.cohortSha256 || proof[2] !== packetSha) throw new Error("No outstanding review for this case and original packet.");
    }
    if (!review) {
      pending.set(key,[key,c.cohortSha256,packetSha]);
      continue;
    }
    const i = positions.get(c.id);
    const prior = i === undefined ? undefined : rows[i];
    const oldBase = prior?.baseline ?? unknown, oldAlt = prior?.alternative ?? unknown;
    const baseline = supplement(oldBase,review.baseline), alternative = supplement(oldAlt,review.alternative);
    if (late && baseline.passed === oldBase.passed && baseline.cost === oldBase.cost
        && alternative.passed === oldAlt.passed && alternative.cost === oldAlt.cost) throw new Error("Late review supplies no new evidence.");
    const merged = { ...c, baseline, alternative };
    if (i === undefined) rows.push(merged);
    else rows[i] = merged;
    if (complete(merged)) pending.delete(key);
    else pending.set(key,[key,c.cohortSha256,packetSha]);
    reviewed.push(merged);
  }
  if (reviewed.length !== reviews.length) throw new Error("Review ID outside the frozen cases.");
  const outstanding = [...pending.values()].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  return { rows, outstanding, reviewed };
}
