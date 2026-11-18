import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { requantizationC, requantizeInt8, type RequantizationMode } from "../src/int8-requantization.ts";

type Input = [value: number, multiplier: number, rightShift: number, zeroPoint: number, minimum: number, maximum: number];
const modes = ["single-rounding", "double-rounding"] as const;
const int32Min = -(2 ** 31), int32Max = 2 ** 31 - 1;

// Independent rounding oracle: choose the closer of the two adjacent integers by exact distance.
function nearest(n: bigint, divisor: bigint, ties: "up" | "away"): bigint {
  const nearZero = n / divisor;
  const further = nearZero + (n < 0n ? -1n : 1n);
  const abs = (v: bigint) => v < 0n ? -v : v;
  const first = abs(n - nearZero * divisor), second = abs(n - further * divisor);
  if (first !== second) return first < second ? nearZero : further;
  return ties === "away" || further > nearZero ? further : nearZero;
}

function oracle([value, multiplier, rightShift, zeroPoint, minimum, maximum]: Input, mode: RequantizationMode) {
  const product = BigInt(value) * BigInt(multiplier);
  const q31 = 2n ** 31n, power = 2n ** BigInt(rightShift);
  const scaled = mode === "single-rounding" ? nearest(product, q31 * power, "up")
    : nearest(nearest(product, q31, "up"), power, "away");
  return Math.max(minimum, Math.min(maximum, Number(scaled) + zeroPoint));
}

function* inputs(): Generator<Input> {
  const half = 2 ** 30;
  for (let value = -128; value <= 127; value++) {
    for (const multiplier of [1, 13, half - 1, half, half + 1, int32Max]) {
      for (let shift = 0; shift <= 7; shift++) yield [value, multiplier, shift, 3, -120, 109];
    }
  }
  for (let shift = 0; shift <= 31; shift++) {
    for (const value of [int32Min, int32Min + 1, -half - 1, -half, -1, 0, 1, half, half + 1, int32Max]) {
      for (const multiplier of [1, half - 1, half, half + 1, int32Max - 1, int32Max]) {
        yield [value, multiplier, shift, -128, -128, 127];
        yield [value, multiplier, shift, 127, -128, 127];
      }
    }
  }
  yield [half + 1, half - 1, 30, 0, -128, 127]; // product is 2^60 - 1, immediately below half.
  yield [int32Max, int32Max, 0, 127, 11, 11];
  yield [int32Min, int32Max, 0, -128, -89, 97];
}

test("single and double rounding specify both signs of halfway and preserve precision beyond binary64", () => {
  const half = 2 ** 30;
  const cases = [
    [-1, half, 0, 0, 0], [-3, half, 0, -1, -1], [1, half, 1, 0, 1],
    [-2, half, 1, 0, -1], [2, half, 1, 1, 1], [3, half, 1, 1, 1],
    [half + 1, half - 1, 30, 0, 1], [int32Min, int32Max, 31, -1, -1], [int32Max, int32Max, 31, 1, 1],
  ];
  for (const [v, m, s, single, double] of cases) {
    assert.equal(requantizeInt8(v, m, s, 0, -128, 127, "single-rounding"), single);
    assert.equal(requantizeInt8(v, m, s, 0, -128, 127, "double-rounding"), double);
  }
  assert.equal(requantizeInt8(-2, half, 1, 7, 6, 9, "double-rounding"), 6);
});

test("right shifts are limited to integer values from zero through 31", () => {
  for (const shift of [-1, 0.5, 32, NaN, Infinity]) {
    assert.throws(() => requantizeInt8(1, 1, shift, 0, -128, 127, "single-rounding"), RangeError);
  }
});

test("scalar requantization matches independent rational distances on all small values and shift boundaries", () => {
  for (const row of inputs()) for (const mode of modes) {
    assert.equal(requantizeInt8(...row, mode), oracle(row, mode), row.join(",") + " " + mode);
  }
});

const cc = "/usr/bin/cc";
test("both generated functions pass strict C11 and exact vectors with undefined-behavior traps", { skip: !existsSync(cc) }, async () => {
  const work = await mkdtemp(join(tmpdir(), "ta-int8-requant-"));
  try {
    const flags = ["-std=c11", "-pedantic-errors", "-Wall", "-Wextra", "-Wconversion", "-Werror", "-O2",
      "-fsanitize=undefined", "-fsanitize-undefined-trap-on-error"];
    for (const [i, mode] of modes.entries()) {
      const name = i === 0 ? "single" : "twice";
      await writeFile(join(work, name + ".c"), requantizationC(mode));
      execFileSync(cc, [...flags, "-Dta_requantize=" + name, "-c", name + ".c", "-o", name + ".o"], { cwd: work });
    }
    const signature = "(int32_t, int32_t, unsigned, int32_t, int32_t, int32_t);";
    const driver = [
      "#include <inttypes.h>", "#include <stdio.h>",
      "int8_t single" + signature, "int8_t twice" + signature,
      "int main(void) {",
      "    int32_t v, m, z, lo, hi; unsigned s; int a, b, got;",
      '    while ((got = scanf("%" SCNd32 " %" SCNd32 " %u %" SCNd32 " %" SCNd32 " %" SCNd32 " %d %d", &v, &m, &s, &z, &lo, &hi, &a, &b)) == 8) {',
      "        if (single(v,m,s,z,lo,hi) != a || twice(v,m,s,z,lo,hi) != b) return 1;",
      "    }",
      "    return got == EOF ? 0 : 2;", "}", "",
    ].join("\n");
    await writeFile(join(work, "check.c"), driver);
    execFileSync(cc, [...flags, "check.c", "single.o", "twice.o", "-o", "check"], { cwd: work });
    const data = Array.from(inputs(), row => [...row, ...modes.map(mode => oracle(row, mode))].join(" ")).join("\n") + "\n";
    execFileSync(join(work, "check"), [], { cwd: work, input: data, timeout: 30_000 });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
