import { readFileSync } from "node:fs";
import { compileFunction, SourceTextModule } from "node:vm";

import type { ObservedLink } from "./types.ts";
import { collectionEdits, type CollectionEditKind } from "./javascript-collection-edits.ts";
import { feedbackWindowSites } from "./javascript-window-sites.ts";

export interface Token {
  kind: "word" | "string" | "template" | "punctuation" | "other";
  text: string;
  start: number;
  end: number;
  match?: number;
}

type LinkRange = Pick<ObservedLink, "kind" | "specifier" | "imported" | "exported"> & {
  start: number;
  end: number;
};

const whitespace = /\s/y;
const identifier = /(?:[$_\p{ID_Start}]|\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\}))(?:[$\u200c\u200d\p{ID_Continue}]|\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\}))*/uy;
const numericLiteral = /(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?n?)/y;
const lineEnding = /^[\r\n\u2028\u2029]/;
const lineBody = /[^\r\n\u2028\u2029]*/y;
const escapeSequence = /\\(\r\n|[\r\n\u2028\u2029]|x[0-9a-fA-F]{2}|u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\})|[0-3][0-7]{0,2}|[4-7][0-7]?|[\s\S])/g;
const singleEscapes: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

function decodeEscapes(text: string): string {
  return text.replace(escapeSequence, (_escape, body: string) => {
    if (lineEnding.test(body)) return "";
    if (body.length > 1 && body[0] === "u") {
      return String.fromCodePoint(Number.parseInt(body[1] === "{" ? body.slice(2, -1) : body.slice(1), 16));
    }
    if (body.length > 1 && body[0] === "x") return String.fromCharCode(Number.parseInt(body.slice(1), 16));
    if (/^[0-7]/.test(body)) return String.fromCharCode(Number.parseInt(body, 8));
    return Object.hasOwn(singleEscapes, body) ? singleEscapes[body] : body;
  });
}

function tokenValue(token: Token): string {
  if (token.kind === "word") return decodeEscapes(token.text);
  const body = token.text.slice(1, -1);
  return decodeEscapes(token.kind === "template" ? body.replace(/\r\n?/g, "\n") : body);
}

function moduleSyntax(source: string): void {
  new SourceTextModule(source);
}

function commonJsSyntax(source: string): void {
  compileFunction(source, ["exports", "require", "module", "__filename", "__dirname"]);
}

function chooseSyntax(file: string, source: string) {
  if (file.endsWith(".cjs")) {
    commonJsSyntax(source);
    return { compile: commonJsSyntax, script: true };
  }
  try {
    moduleSyntax(source);
    return { compile: moduleSyntax, script: false };
  } catch (moduleError) {
    if (file.endsWith(".mjs")) throw moduleError;
    try {
      commonJsSyntax(source);
      return { compile: commonJsSyntax, script: true };
    } catch {
      throw moduleError;
    }
  }
}

function quotedEnd(source: string, start: number, delimiter: string): number {
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === delimiter) return index + 1;
    if (source[index] === "\\") index += 1;
  }
  throw new Error("Could not locate the end of a string literal.");
}

function regexpEnd(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const character = source[index++];
    if (character === "\\") index += 1;
    else if (character === "[") inClass = true;
    else if (character === "]") inClass = false;
    else if (character === "/" && !inClass) {
      identifier.lastIndex = index;
      return identifier.test(source) ? identifier.lastIndex : index;
    }
  }
  throw new Error("Could not locate the end of a regular expression.");
}

function tokenize(source: string, canCompile: (start: number, insertion: string, end?: number) => boolean, script: boolean) {
  const tokens: Token[] = [];
  const open: number[] = [];
  let position = 0;

  function emit(kind: Token["kind"], end: number, text = source.slice(position, end)): Token {
    const token = { kind, text, start: position, end };
    tokens.push(token);
    position = end;
    return token;
  }

  function templateSegment(initial: boolean) {
    let index = initial ? position + 1 : position;
    while (index < source.length) {
      if (source[index] === "\\") {
        index += 2;
      } else if (source[index] === "`") {
        emit(initial ? "template" : "other", index + 1);
        return;
      } else if (source.startsWith("${", index)) {
        open.push(tokens.length);
        emit("punctuation", index + 2, "${");
        return;
      } else {
        index += 1;
      }
    }
    throw new Error("Could not locate the end of a template literal.");
  }

  while (position < source.length) {
    whitespace.lastIndex = position;
    if (whitespace.test(source)) {
      position = whitespace.lastIndex;
      continue;
    }
    if (source.startsWith("//", position) || (position === 0 && source.startsWith("#!"))
      || (script && (source.startsWith("<!--", position)
        || (source.startsWith("-->", position) && canCompile(position + 3, "\u0001"))))) {
      lineBody.lastIndex = position;
      lineBody.exec(source);
      position = lineBody.lastIndex;
      continue;
    }
    if (source.startsWith("/*", position)) {
      const closing = source.indexOf("*/", position + 2);
      if (closing < 0) throw new Error("Could not locate the end of a block comment.");
      position = closing + 2;
      continue;
    }

    const character = source[position];
    if (character === "'" || character === '"') {
      emit("string", quotedEnd(source, position, character));
      continue;
    }
    if (character === "`") {
      templateSegment(true);
      continue;
    }
    if (character === "/" && canCompile(position + 1, "\u0001")) {
      emit("other", regexpEnd(source, position));
      continue;
    }
    identifier.lastIndex = position;
    const word = identifier.exec(source);
    if (word) {
      emit("word", identifier.lastIndex);
      continue;
    }
    numericLiteral.lastIndex = position;
    if (numericLiteral.test(source)) {
      emit("other", numericLiteral.lastIndex);
      continue;
    }
    if (character === "(" || character === "{" || character === "[") {
      open.push(tokens.length);
      emit("punctuation", position + 1);
      continue;
    }
    if (character === ")" || character === "}" || character === "]") {
      const start = open.pop();
      const opener = start === undefined ? undefined : tokens[start];
      const expected = character === ")" ? "(" : character === "]" ? "[" : "{";
      if (!opener || !opener.text.endsWith(expected)) throw new Error("Could not locate the matching source delimiter.");
      opener.match = tokens.length;
      emit("punctuation", position + 1).match = start;
      if (opener.text === "${") templateSegment(false);
      continue;
    }
    const punctuation = source.startsWith("...", position) ? "..." : source.startsWith("?.", position) ? "?." : character;
    emit("punctuation", position + punctuation.length);
  }
  if (open.length > 0) throw new Error("Could not locate the closing source delimiter.");
  return tokens;
}

function moduleName(token: Token | undefined): token is Token {
  return token?.kind === "word" || token?.kind === "string";
}

function namedLinks(tokens: Token[], start: number, kind: "import" | "named-reexport"): LinkRange[] {
  const first = tokens[start + 1];
  if (!first) return [];
  const hasDefault = kind === "import" && first.kind === "word";
  const group = tokens[start + (hasDefault ? 3 : 1)];
  const closing = group?.text === "{" ? group.match : undefined;
  let from = closing === undefined ? start + 2 : closing + 1;
  if (hasDefault && tokens[start + 2]?.text === "," && group?.text === "*") from = start + 6;
  if (tokens[from]?.text !== "from" || tokens[from + 1]?.kind !== "string") return [];
  if (!hasDefault && closing === undefined) return [];

  const specifier = tokenValue(tokens[from + 1]);
  const links: LinkRange[] = [];
  if (hasDefault) {
    links.push({ kind, specifier, imported: "default", exported: null, start: first.start, end: first.end });
  }
  if (closing !== undefined) {
    let index = start + (hasDefault ? 4 : 2);
    while (index < closing) {
      const imported = tokens[index++];
      const hasAlias = tokens[index]?.text === "as";
      const last = hasAlias ? tokens[index + 1] : imported;
      if (!moduleName(imported) || !moduleName(last)) throw new Error("Could not read the named module binding.");
      links.push({
        kind, specifier, imported: tokenValue(imported),
        exported: kind === "named-reexport" ? tokenValue(last) : null,
        start: imported.start, end: last.end,
      });
      index += hasAlias ? 3 : 1;
    }
  }
  return links;
}

function literalArgument(tokens: Token[], start: number, end: number): string | null {
  let first = start;
  let last = first;
  while (last < end && tokens[last].text !== ",") {
    last = (tokens[last].match ?? last) + 1;
  }
  while (tokens[first]?.text === "(" && tokens[first].match === last - 1) {
    first += 1;
    last -= 1;
  }
  if (last !== first + 1) return null;
  const argument = tokens[first];
  return argument.kind === "string" || argument.kind === "template" ? tokenValue(argument) : null;
}

function compileProbe(source: string, compile: (source: string) => void) {
  return function canCompile(start: number, insertion: string, end = start): boolean {
    try {
      compile(source.slice(0, start) + insertion + source.slice(end));
      return true;
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  };
}

function extractRanges(file: string, source: string): LinkRange[] {
  const { compile, script } = chooseSyntax(file, source);
  if (!/\b(?:import|export)\b/.test(source)) return [];
  const canCompile = compileProbe(source, compile);
  // An inserted control character is valid inside a regexp literal. V8 rejects
  // it in code, so the same grammar distinguishes a leading slash from division.
  const tokens = tokenize(source, canCompile, script);
  const links: LinkRange[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind !== "word" || (token.text !== "import" && token.text !== "export")) continue;
    const previous = tokens[index - 1]?.text;
    if (previous === "." || previous === "?." || previous === "#") continue;
    const next = tokens[index + 1];
    if (token.text === "import" && next?.text === "(" && next.match !== undefined) {
      const closing = next.match;
      // A method name can be changed to the reserved word `default`. A dynamic
      // import followed by a block through automatic semicolon insertion cannot.
      if (tokens[closing + 1]?.text === "{" && canCompile(token.start, "default", token.end)) continue;
      links.push({ kind: "dynamic-import", specifier: literalArgument(tokens, index + 2, closing),
        imported: null, exported: null, start: token.start, end: tokens[closing].end });
    } else {
      links.push(...namedLinks(tokens, index, token.text === "import" ? "import" : "named-reexport"));
    }
  }
  return links;
}

const replacements = new Map([
  ["<", ["<=", ">"]], ["<=", ["<", ">="]], [">", [">=", "<"]], [">=", [">", "<="]],
  ["===", ["!=="]], ["!==", ["==="]], ["&&", ["||"]], ["||", ["&&"]],
  ["+", ["-", "*", "/", "%"]], ["-", ["+", "*", "/", "%"]],
  ["*", ["/", "+", "-", "%"]], ["/", ["*", "%", "+", "-"]], ["%", ["/", "*", "+", "-"]],
]);
const operator = />>>=|===|!==|>>>|<<=|>>=|\*\*=|&&=|\|\|=|<<|>>|\+\+|--|\*\*|&&|\|\||[<>=!+*/%&|^-]=|[<>=!+*/%&|^-]/y;

function findOperatorEdits(source: string, budget: number) {
  moduleSyntax(source);
  const sourceBytes = Buffer.byteLength(source);
  const canCompile = compileProbe(source, moduleSyntax);
  const tokens = tokenize(source, canCompile, false);
  const sites: { start: number; end: number; options: string[] }[] = [];
  for (let index = 1; index < tokens.length; index++) {
    const { start, kind } = tokens[index];
    if (kind !== "punctuation" || source.slice(tokens[index - 1].end, start).trim() !== "/* ta:edit */") continue;
    operator.lastIndex = start;
    const token = operator.exec(source)?.[0];
    const options = token === undefined ? undefined : replacements.get(token);
    if (!options) continue;
    if (sites.length >= 16) throw new Error("Coding proposal exceeds the sixteen marked operator sites.");
    sites.push({ start, end: start + token.length, options });
  }
  const edits: { start: number; end: number; replacement: string }[] = [];
  for (let option = 0; option < 4; option++) {
    for (const { start, end, options } of sites) {
      const candidate = options[option];
      if (candidate === undefined) continue;
      const replacement = /\s/u.test(source[end] ?? "") ? candidate : candidate + " ";
      if (sourceBytes - (end - start) + replacement.length > 256 * 1024) continue;
      if (!canCompile(start, replacement, end)) continue;
      edits.push({ start, end, replacement });
      if (edits.length === budget) return edits;
    }
  }
  return edits;
}

export function observeOperatorEdits() {
  const { source, budget } = JSON.parse(readFileSync(0, "utf8")) as { source: string; budget: number };
  try {
    process.stdout.write(JSON.stringify({ edits: findOperatorEdits(source, budget) }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}

export function observeCollectionEdits() {
  const { source, budget, order } = JSON.parse(readFileSync(0, "utf8")) as
    { source: string; budget: number; order: CollectionEditKind[] };
  try {
    moduleSyntax(source);
    const canCompile = compileProbe(source, moduleSyntax);
    const tokens = tokenize(source, canCompile, false);
    process.stdout.write(JSON.stringify({ edits: collectionEdits(source, tokens, canCompile, budget, order) }));
  } catch (error) {
    if (error instanceof SyntaxError) process.stdout.write(JSON.stringify({ edits: [] }));
    else process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}

export function observeFeedbackWindowSites() {
  const { source } = JSON.parse(readFileSync(0, "utf8")) as { source: string };
  try {
    moduleSyntax(source);
    const canCompile = compileProbe(source, moduleSyntax);
    const sites = feedbackWindowSites(source, tokenize(source, canCompile, false), canCompile);
    process.stdout.write(JSON.stringify({ sites }));
  } catch (error) {
    if (error instanceof SyntaxError) process.stdout.write(JSON.stringify({ sites: [] }));
    else process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}

export function observeSyntax() {
  const inputs = JSON.parse(readFileSync(0, "utf8")) as { file: string; source: string }[];
  const ranges = [];
  for (const { file, source } of inputs) {
    try {
      ranges.push(extractRanges(file, source));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stdout.write(JSON.stringify({ error: `JavaScript parse error in ${file}: ${message}` }));
      return;
    }
  }
  process.stdout.write(JSON.stringify({ ranges }));
}
