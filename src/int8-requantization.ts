export type RequantizationMode = "single-rounding" | "double-rounding";

/**
 * Exact Q31 scaling for validated int32 accumulators, positive int32 multipliers,
 * signed int8 zero points and ordered signed int8 clamp bounds. Shifts are rightward.
 */
export function requantizeInt8(value: number, multiplier: number, rightShift: number,
  zeroPoint: number, minimum: number, maximum: number, mode: RequantizationMode): number {
  if (!Number.isInteger(rightShift) || rightShift < 0 || rightShift > 31) {
    throw new RangeError("Expected an integer right shift from 0 through 31.");
  }
  const shift = BigInt(rightShift);
  const product = BigInt(value) * BigInt(multiplier);
  const bits = mode === "single-rounding" ? 31n + shift : 31n;
  // The first rounding (or the only one) takes an exact half towards positive infinity.
  let rounded = (product + (1n << (bits - 1n))) >> bits;
  if (mode === "double-rounding") {
    const divisor = 1n << shift;
    // BigInt division truncates toward zero. A signed half-bias takes second-stage ties away from zero.
    rounded = (rounded + (rounded < 0n ? -divisor / 2n : divisor / 2n)) / divisor;
  }
  return Math.max(minimum, Math.min(maximum, Number(rounded) + zeroPoint));
}

/** Emit once per translation unit. Validated layer parameters use only right shifts from 0 to 31. */
export function requantizationC(mode: RequantizationMode): string {
  const bits = mode === "single-rounding" ? "31u + right_shift" : "31u";
  return [
    "#include <stdint.h>",
    "#include <stdlib.h>",
    "",
    "int8_t ta_requantize(int32_t value, int32_t multiplier, unsigned right_shift,",
    "                     int32_t zero_point, int32_t minimum, int32_t maximum) {",
    "    if (right_shift > 31u) abort();",
    "    const unsigned bits = " + bits + ";",
    "    const int64_t product = (int64_t)value * multiplier;",
    // The largest product magnitude is below 2^62. Both its negation and the half-bias fit.
    "    const uint64_t magnitude = (uint64_t)(product < 0 ? -product : product);",
    "    const uint64_t half = UINT64_C(1) << (bits - 1u);",
    // A negative exact half rounds toward zero in stage one, so its magnitude gets one less bias.
    "    uint64_t scaled = (magnitude + half - (uint64_t)(product < 0)) >> bits;",
    ...(mode === "double-rounding" ? [
      "    const uint64_t step = UINT64_C(1) << right_shift;",
      "    scaled = (scaled + step / 2u) >> right_shift;",
    ] : []),
    "    int64_t rounded = (product < 0 ? -(int64_t)scaled : (int64_t)scaled) + zero_point;",
    "    if (rounded < minimum) rounded = minimum;",
    "    if (rounded > maximum) rounded = maximum;",
    "    return (int8_t)rounded;",
    "}",
    "",
  ].join("\n");
}
