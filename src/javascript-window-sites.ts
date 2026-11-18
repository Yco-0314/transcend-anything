import type { Token } from "./javascript-syntax.ts";

type Literal = { start: number; end: number; value: number };
export type FeedbackWindowSite = { first: Literal; second?: Literal };

function literal(source: string, tokens: Token[], from: number, to: number): Literal | undefined {
  const sign = tokens[from]?.text === "-";
  if (to - from !== (sign ? 2 : 1)) return;
  const token = tokens[to - 1];
  if (token.kind !== "other" || !/^(?:\d|\.\d)/u.test(token.text)) return;
  // Preserve any comments within or around the arguments.
  if (sign && source.slice(tokens[from].end, token.start).trim()) return;
  const value = (sign ? -1 : 1) * Number(token.text.replaceAll("_", ""));
  if (Number.isSafeInteger(value)) return { start: tokens[from].start, end: token.end, value };
}

export function feedbackWindowSites(source: string, tokens: Token[], canCompile: (start: number, insertion: string) => boolean) {
  const sites: FeedbackWindowSite[] = [];
  let probes = 0;
  for (let dot = 0; dot < tokens.length; dot++) {
    const open = tokens[dot + 2];
    if (tokens[dot].text !== "." || tokens[dot + 1]?.text !== "slice" || open?.text !== "(" || open.match === undefined) continue;
    const from = dot + 3;
    const to = tokens[open.match - 1]?.text === "," ? open.match - 1 : open.match;
    if (to <= from || to - from > 5) continue;
    let comma = from;
    while (comma < to && tokens[comma].text !== ",") comma++;
    const first = literal(source, tokens, from, comma);
    const second = comma < to ? literal(source, tokens, comma + 1, to) : undefined;
    if (!first || (comma < to && !second)) continue;
    if (++probes > 32) break;
    if (canCompile(open.start, "?.")) sites.push({ first, ...(second && { second }) });
    if (sites.length === 8) break;
  }
  return sites;
}
