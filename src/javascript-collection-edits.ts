import type { Token } from "./javascript-syntax.ts";

export const collectionEditKinds = ["all-items", "one-more-item", "one-fewer-item"] as const;
export type CollectionEditKind = (typeof collectionEditKinds)[number];
export type CollectionSourceEdit = { kind: CollectionEditKind; start: number; end: number; replacement: string };

type Window = { bound: Token; count: number; suffix: boolean };
type Probe = (at: number, insertion: string, end?: number) => boolean;

function integerLiteral(token: Token | undefined) {
  if (token?.kind !== "other" || !/^(?:\d|\.\d)/u.test(token.text)) return;
  const value = Number(token.text.replaceAll("_", ""));
  if (Number.isSafeInteger(value)) return value;
}

function literalWindow(tokens: Token[], dot: number): Window | undefined {
  if (tokens[dot].text !== "." || tokens[dot + 1]?.text !== "slice" || tokens[dot + 2]?.text !== "(") return;
  const close = tokens[dot + 2].match;
  if (close === undefined) return;
  const first = dot + 3;
  const end = tokens[close - 1]?.text === "," ? close - 1 : close;
  const suffix = tokens[first]?.text === "-";
  if (suffix) {
    if (end !== first + 2) return;
  } else if (end !== first + 3 || integerLiteral(tokens[first]) !== 0 || tokens[first + 1].text !== ",") return;
  const bound = tokens[end - 1];
  const count = integerLiteral(bound);
  if (count !== undefined && count > 0) return { bound, count, suffix };
}

function replacementFor({ count, suffix }: Window, kind: CollectionEditKind) {
  switch (kind) {
    case "all-items": return suffix ? "0" : "void 0";
    case "one-more-item": return count < Number.MAX_SAFE_INTEGER ? String(count + 1) : undefined;
    // slice(-0) starts at zero. Give this one-element suffix equal endpoints instead.
    case "one-fewer-item": return suffix && count === 1 ? "1, -1" : String(count - 1);
  }
}

export function collectionEdits(source: string, tokens: Token[], canCompile: Probe, budget: number,
  order: readonly CollectionEditKind[]) {
  const windows: Window[] = [];
  let probes = 0;
  for (let i = 0; i < tokens.length; i++) {
    const window = literalWindow(tokens, i);
    if (!window) continue;
    if (++probes > 32) break;
    // Optional calls are legal at ordinary call sites but illegal as the callee
    // of 'new'. Probe grammar on a copy without executing the input module.
    if (canCompile(tokens[i + 2].start, "?.")) windows.push(window);
    if (windows.length === 16) break;
  }
  const result: CollectionSourceEdit[] = [];
  const sourceBytes = Buffer.byteLength(source);
  for (const kind of order) {
    for (const window of windows) {
      const replacement = replacementFor(window, kind);
      if (replacement === undefined) continue;
      const { start, end } = window.bound;
      if (sourceBytes + replacement.length - (end - start) > 256 * 1024) continue;
      if (!canCompile(start, replacement, end)) continue;
      result.push({ kind, start, end, replacement });
      if (result.length === budget) return result;
    }
  }
  return result;
}
