# u16 expression language

`ta u16-compile <source.u16>` translates one local file to freestanding C11 with the `ta-u16@1` compiler marker. The generated function has the signature `uint16_t map_u16(uint16_t input)`. The embedding caller supplies input and handles output.

For example, save this program as `sample.u16`.

```text
fn map(x: u16) -> u16 {
  ((x << (x & 31)) ^ 0x3456) + 1
}
```

Write generated C to a separate path, then compile it with a C11 toolchain for the intended target.

```sh
ta u16-compile sample.u16 > sample.c
clang -std=c11 -ffreestanding -c sample.c -o sample.o
```

### Linux Kbuild

`ta u16-compile --target linux-kernel sample.u16 > generated.c` emits a translation unit using `<linux/types.h>` and `u16 map_u16(u16 input)`. Link it with your caller using the same configured kernel build tree. The following Kbuild file combines `verify_main.c` and `generated.c` into one module.

```makefile
obj-m := ta_u16_verify.o
ta_u16_verify-y := verify_main.o generated.o
```

Build in the module directory with `make -C "$KDIR" M="$PWD" W=1 modules`, where `KDIR` names the kernel build tree. The caller supplies module initialization, license declaration and any test harness. The arithmetic function has no kernel entry point of its own. The default target and explicit `--target c11` preserve the original C11 output. [Linux external module build contract](https://docs.kernel.org/kbuild/modules.html)

### Qualify a repair

The included example should increment an unsigned input and clamp the result at 255. The baseline adds one in 16 bits before comparing. At 65,535 it wraps to zero. The candidate checks the bound before adding. Run these commands from a directory containing the installed `fixtures/`.

```sh
node fixtures/u16/saturating-increment-reference.mjs > reference.u16le
ta u16-trial fixtures/u16/saturating-increment-baseline.u16 fixtures/u16/saturating-increment.u16 reference.u16le
ta u16-trial-replay /path/to/u16-trial-directory
```

Provide an independently derived table of exactly 131,072 bytes. At byte offset `2*x`, encode the expected result for input `x` as a little-endian unsigned 16-bit integer. The trial interprets both programs over all 65,536 inputs, records their output digests and first counterexamples, and reports how many inputs the change fixed or regressed. Exit 0 with `repaired` means the candidate matches the entire table and fixes at least one baseline error. Exit 0 with `equivalent` means both match it. Any candidate mismatch yields `rejected` and exit 1. Malformed inputs and replay mismatches yield exit 2.

The archive contains the original programs, supplied table, report, and both C11 and kernel C sources for each program. Replay recomputes the report and compares each generated file byte for byte. Reference quality is the caller's responsibility. To qualify a compiled binary, build the archived C and run a separate target harness. Measure code size and runtime against a fixed implementation for performance claims.

## Grammar

A program is UTF-8 text containing the fixed signature and a single expression. The language uses ASCII tokens and allows spaces, tabs, CR and LF between them. Decimal literals have one to five digits. Hexadecimal literals have a lowercase `0x` prefix and one to four hexadecimal digits. All literals range from 0 to 65,535.

```ebnf
program    = "fn", "map", "(", "x", ":", "u16", ")", "->", "u16",
             "{", expression, "}", EOF ;
expression = bits-or, [ "?", expression, ":", expression ] ;
bits-or    = bits-xor,  { "|", bits-xor } ;
bits-xor   = bits-and,  { "^", bits-and } ;
bits-and   = compare,   { "&", compare } ;
compare    = shift,     { ("==" | "!=" | "<" | "<=" | ">" | ">="), shift } ;
shift      = sum,       { ("<<" | ">>"), sum } ;
sum        = product,   { ("+" | "-"), product } ;
product    = unary,     { "*", unary } ;
unary      = ("-" | "~"), unary | atom ;
atom       = "x" | decimal | hex | "(", expression, ")" ;
```

## Semantics

Every expression produces an unsigned 16-bit value. Arithmetic and bitwise complement are reduced modulo 65,536. Right shift fills with zero. Both shifts produce zero when the count is 16 or more. Comparisons use unsigned values and yield 0 or 1. The conditional uses its first arm for a nonzero test. Infix chains associate left and conditional expressions associate right. The grammar defines precedence.

The generated function has no side effects. Its C lowering may compute both conditional arms. Every operation has a result on every u16 input, including out-of-range shift counts.

## Command contract

On success the command exits 0 and emits a single deterministic C source file to stdout. C output omits paths and timestamps. The command uses the process working directory to resolve a relative input path. It reads the requested file and requires no project or workspace.

File, encoding, syntax and limit errors exit 2 with a diagnostic on stderr and empty stdout. The compiler accepts at most 16 KiB, 512 non-whitespace tokens and 64 recursive expression levels. The input is opened read-only and the command creates no files. The compiler marker identifies the emitted language and lowering version. Keep it with qualification records when using the output in a build pipeline.
