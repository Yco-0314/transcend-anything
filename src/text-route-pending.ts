import { digestImprovement as sha } from "./improvement-store.ts";
import { routeRowLimit, type RouteRow } from "./text-route-input.ts";

type Commitment = { ticketSha256: string; predictionsSha256: string };
type Entries = Map<string, Commitment>;
type Scope = "all" | "requested";
export type PendingReviews = { entries: Entries; bytes: string; scope: Scope };

// Each line commits the ID, all input features, and the packet that admitted this ticket.
export const pendingByteLimit = 195 * routeRowLimit;
export function ticketDigest(row: RouteRow) {
  return sha(JSON.stringify([row.id, row.text, row.topic ?? null, row.context ?? null]));
}

export function freezePending(entries: Entries, scope: Scope): PendingReviews {
  if (entries.size > routeRowLimit) throw new Error("Too many pending text routing reviews.");
  const bytes = [...entries.keys()].sort().map(id => {
    const { ticketSha256, predictionsSha256 } = entries.get(id);
    return id + ":" + ticketSha256 + ":" + predictionsSha256 + "\n";
  }).join("");
  return { entries, bytes, scope };
}

export function verifyPendingTraining(pending: PendingReviews, training: RouteRow[]) {
  let omitted = pending.entries.size;
  for (const row of training) {
    const proof = pending.entries.get(sha(row.id));
    if (!proof) continue;
    if (row.queue !== null || ticketDigest(row) !== proof.ticketSha256) throw new Error("Pending ticket collides with training data.");
    omitted--;
  }
  if (training.length + omitted > routeRowLimit) throw new Error("Insufficient cumulative training row capacity for pending tickets.");
}

export function readPending(raw: Buffer, expected: string, knownIds: Set<string>, scope: Scope): PendingReviews {
  if (scope !== "all" && scope !== "requested") throw new Error("Invalid pending review scope.");
  if (sha(raw) !== expected || raw.length % 195 !== 0) throw new Error("Pending reviews differ from their fit receipt.");
  const entries: Entries = new Map();
  let previous = "";
  for (let offset = 0; offset < raw.length; offset += 195) {
    const line = raw.toString("latin1", offset, offset + 195);
    if (!/^[a-f0-9]{64}:[a-f0-9]{64}:[a-f0-9]{64}\n$/u.test(line)) throw new Error("Invalid pending review.");
    const id = line.slice(0, 64);
    if (id <= previous || !knownIds.has(id)) throw new Error("Unregistered or unordered pending review.");
    entries.set(id, { ticketSha256: line.slice(65, 129), predictionsSha256: line.slice(130, 194) });
    previous = id;
  }
  return { entries, bytes: raw.toString("ascii"), scope };
}

export function retainReviews(parent: PendingReviews | undefined, tickets: RouteRow[], reviews: Map<string, string | null>, predictionsSha256: string, scope: Scope) {
  const entries = new Map(parent?.entries);
  for (const ticket of tickets) {
    const label = reviews.get(ticket.id);
    if (typeof label === "string" || (scope === "requested" && label !== null)) continue;
    entries.set(sha(ticket.id), { ticketSha256: ticketDigest(ticket), predictionsSha256 });
  }
  return freezePending(entries, scope);
}
