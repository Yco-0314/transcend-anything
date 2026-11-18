import { readBounded } from "./local-archive.ts";

export const u16CompilerVersion = "ta-u16@1";

export const u16SourceLimit = 16 * 1024;
const tokenLimit = 512;
const depthLimit = 64;
const u16Max = 65535;
const signature = ["fn", "map", "(", "x", ":", "u16", ")", "->", "u16", "{"];
const binding = {
  "|": 1, "^": 2, "&": 3,
  "==": 4, "!=": 4, "<": 4, "<=": 4, ">": 4, ">=": 4,
  "<<": 5, ">>": 5, "+": 6, "-": 6, "*": 7,
} as const;

type Binary = keyof typeof binding;
type Unary = "-" | "~";
export type Expression =
  | { kind: "input" }
  | { kind: "literal"; value: number }
  | { kind: "unary"; operator: Unary; operand: Expression }
  | { kind: "binary"; operator: Binary; left: Expression; right: Expression }
  | { kind: "conditional"; test: Expression; yes: Expression; no: Expression };
type Token = { spelling: string | null; offset: number };

function tokenize(source: string) {
  const matchToken = /[ \t\r\n]+|0x[0-9a-fA-F]+|[0-9]+|[A-Za-z_][A-Za-z0-9_]*|->|<<|>>|==|!=|<=|>=|[{}():?~*+\-<>&^|]/uy;
  const whitespace = /^[ \t\r\n]/u;
  const tokens: Token[] = [];
  let offset = 0;
  while (offset < source.length) {
    matchToken.lastIndex = offset;
    const spelling = matchToken.exec(source)?.[0];
    if (spelling === undefined) throw new Error(`Unrecognized character at offset ${offset}.`);
    if (!whitespace.test(spelling)) {
      if (tokens.length === tokenLimit) throw new Error(`Source exceeds ${tokenLimit} tokens.`);
      tokens.push({ spelling, offset });
    }
    offset += spelling.length;
  }
  tokens.push({ spelling: null, offset });
  return tokens;
}

function isBinary(value: string | null): value is Binary {
  return value !== null && Object.hasOwn(binding, value);
}

function literal(spelling: string, offset: number) {
  const hex = spelling.startsWith("0x");
  const digits = hex ? spelling.slice(2) : spelling;
  if (digits.length > (hex ? 4 : 5)) throw new Error(`Integer literal exceeds its digit limit at offset ${offset}.`);
  const value = Number.parseInt(digits, hex ? 16 : 10);
  if (value > u16Max) throw new Error(`Integer literal is outside u16 at offset ${offset}.`);
  return value;
}

class Parser {
  private position = 0;
  private readonly tokens: Token[];

  constructor(source: string) {
    this.tokens = tokenize(source);
  }

  private peek() {
    return this.tokens[this.position];
  }

  private expect(spelling: string | null) {
    const token = this.peek();
    if (token.spelling !== spelling) {
      const expected = spelling === null ? "end of input" : JSON.stringify(spelling);
      throw new Error(`Syntax error: expected ${expected} at offset ${token.offset}.`);
    }
    this.position++;
  }

  program() {
    for (const token of signature) this.expect(token);
    const body = this.expression(0, 1);
    this.expect("}");
    this.expect(null);
    return body;
  }

  private atom(depth: number): Expression {
    const { spelling, offset } = this.peek();
    if (spelling === "-" || spelling === "~") {
      this.position++;
      return { kind: "unary", operator: spelling, operand: this.expression(8, depth + 1) };
    }
    if (spelling === "(") {
      this.position++;
      const body = this.expression(0, depth + 1);
      this.expect(")");
      return body;
    }
    if (spelling === "x") {
      this.position++;
      return { kind: "input" };
    }
    if (spelling !== null && /^[0-9]/u.test(spelling)) {
      this.position++;
      return { kind: "literal", value: literal(spelling, offset) };
    }
    throw new Error(`Syntax error: expected expression at offset ${offset}.`);
  }

  private expression(precedence: number, depth: number): Expression {
    if (depth > depthLimit) throw new Error(`Source exceeds ${depthLimit} expression levels.`);
    let left = this.atom(depth);
    let operator = this.peek().spelling;
    while (isBinary(operator) && binding[operator] >= precedence) {
      this.position++;
      const right = this.expression(binding[operator] + 1, depth + 1);
      left = { kind: "binary", operator, left, right };
      operator = this.peek().spelling;
    }
    if (precedence !== 0 || operator !== "?") return left;
    this.position++;
    const yes = this.expression(0, depth + 1);
    this.expect(":");
    const no = this.expression(0, depth + 1);
    return { kind: "conditional", test: left, yes, no };
  }
}

type Target = "c11" | "linux-kernel";

export function lowerU16(body: Expression, target: Target) {
  const kernel = target === "linux-kernel";
  const u16 = kernel ? "u16" : "uint16_t";
  const u32 = kernel ? "u32" : "uint32_t";
  const indent = kernel ? "\t" : "    ";
  const constant = (value: number) => kernel ? `${value}U` : `UINT32_C(${value})`;
  const statements: string[] = [];

  function emit(value: Expression): string {
    if (value.kind === "input") return "x";
    if (value.kind === "literal") return constant(value.value);

    let expression: string;
    if (value.kind === "unary") {
      const operand = emit(value.operand);
      expression = value.operator === "-" ? `${constant(65536)} - ${operand}` : `${constant(u16Max)} ^ ${operand}`;
    } else if (value.kind === "conditional") {
      expression = `${emit(value.test)} != ${constant(0)} ? ${emit(value.yes)} : ${emit(value.no)}`;
    } else {
      const left = emit(value.left);
      const right = emit(value.right);
      expression = `${left} ${value.operator} ${right}`;
      if (value.operator === "<<" || value.operator === ">>") {
        expression = `${right} < ${constant(16)} ? (${expression}) : ${constant(0)}`;
      }
    }
    const result = `v${statements.length}`;
    statements.push(`${indent}const ${u32} ${result} = (${u32})(${expression}) & ${constant(u16Max)};`);
    return result;
  }

  const result = emit(body);
  const prototype = `${u16} map_u16(${u16} input)`;
  const prologue = kernel
    ? [`/* ${u16CompilerVersion} linux-kernel@1 */`, "#include <linux/types.h>", "",
      prototype + ";", "", prototype, "{", `${indent}const u32 x = input;`]
    : [`/* ${u16CompilerVersion} */`, "#include <stdint.h>", "",
      prototype + " {", "    const uint32_t x = input;", "    (void)x;"];
  return [...prologue, ...statements, ...(kernel ? [indent + "(void)x;"] : []),
    `${indent}return (${u16})${result};`, "}", ""].join("\n");
}

export function parseU16(bytes: Buffer): Expression {
  if (bytes.length > u16SourceLimit) throw new Error("Source exceeds the u16 byte budget.");
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("The u16 source is not valid UTF-8.");
  }
  return new Parser(source).program();
}

export async function compileU16(path: string, target: Target = "c11"): Promise<string> {
  return lowerU16(parseU16(await readBounded(path, u16SourceLimit)), target);
}
