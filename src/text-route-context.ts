import { routeRowLimit, type RouteRow } from "./text-route-input.ts";

export type TextRouteContextPolicy = { minObservations: number; minAgreement: { numerator: number; denominator: number } };

function hasFields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function parseTextRouteContextPolicy(value: unknown): TextRouteContextPolicy {
  if (!hasFields(value, ["minObservations", "minAgreement"]) || !hasFields(value.minAgreement, ["numerator", "denominator"])) {
    throw new Error("Invalid text routing context policy.");
  }
  const { minObservations, minAgreement: { numerator, denominator } } = value;
  if (typeof minObservations !== "number" || !Number.isSafeInteger(minObservations) || minObservations < 1 || minObservations > routeRowLimit
      || typeof numerator !== "number" || !Number.isSafeInteger(numerator) || numerator < 1
      || typeof denominator !== "number" || !Number.isSafeInteger(denominator) || numerator > denominator) {
    throw new Error("Invalid text routing context thresholds.");
  }
  return { minObservations, minAgreement: { numerator, denominator } };
}

export function fitContextVotes(rows: RouteRow[], policy: TextRouteContextPolicy) {
  const byContext = new Map<string, Map<string, number>>();
  for (const { context, queue } of rows) {
    if (context === undefined || typeof queue !== "string") continue;
    const votes = byContext.get(context) ?? new Map<string, number>();
    votes.set(queue, (votes.get(queue) ?? 0) + 1);
    byContext.set(context, votes);
  }
  const { numerator, denominator } = policy.minAgreement;
  const decisions = new Map<string, { reason: string; observations: number; leadingVotes: number; selectedQueue: string | null }>();
  const routes: [string, string][] = [];
  for (const [context, votes] of byContext) {
    const observations = [...votes.values()].reduce((sum, n) => sum + n, 0);
    const leadingVotes = Math.max(...votes.values());
    const winners = [...votes].filter(([, n]) => n === leadingVotes);
    let reason = "context-majority";
    if (winners.length !== 1) reason = "tied";
    else if (observations < policy.minObservations) reason = "insufficient-observations";
    else if (BigInt(leadingVotes) * BigInt(denominator) < BigInt(observations) * BigInt(numerator)) reason = "insufficient-agreement";
    const selectedQueue = reason === "context-majority" ? winners[0][0] : null;
    decisions.set(context, { reason, observations, leadingVotes, selectedQueue });
    if (selectedQueue !== null) routes.push([context, selectedQueue]);
  }
  routes.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { decisions, routes };
}
