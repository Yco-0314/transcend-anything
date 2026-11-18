import { cArray } from "./int8-linear.ts";
import type { Int8LinearPacket } from "./int8-linear-trial.ts";

// The checker reads the original coefficients and independent packet answers. It never uses the synthesis plan.
export function int8SynthesisCheck({ weights, bias, inputs, expected }: Int8LinearPacket) {
  const rows = weights.length, columns = weights[0].length, samples = inputs.length;
  const vectors = samples + 1 + columns + 2;
  const source = [
    "#include <stdint.h>", "#include <inttypes.h>", "#include <stdio.h>",
    `#define ROWS ${rows}u\n#define COLS ${columns}u\n#define SAMPLES ${samples}u`,
    cArray("int8_t", "weights", weights.flat()),
    cArray("int32_t", "bias", bias),
    cArray("int8_t", "samples", inputs.flat()),
    cArray("int32_t", "expected", expected.flat()),
    "void ta_linear(const int8_t *, int32_t *);",
    String.raw`
static int check(const char *family, unsigned v, const int8_t *input, const int32_t *want) {
    int32_t result[ROWS];
    for (unsigned r = 0; r < ROWS; ++r) result[r] = want[r] == INT32_MIN ? INT32_MAX : INT32_MIN;
    ta_linear(input, result);
    for (unsigned r = 0; r < ROWS; ++r) {
        if (result[r] != want[r]) {
            printf("{\"status\":\"failed\",\"family\":\"%s\",\"vector\":%u,\"output\":%u,"
                   "\"expected\":%" PRId32 ",\"actual\":%" PRId32 "}\n", family, v, r, want[r], result[r]);
            return 1;
        }
    }
    return 0;
}

int main(void) {
    int8_t input[COLS] = {0};
    int32_t want[ROWS];
    for (unsigned v = 0; v < SAMPLES; ++v) {
        if (check("sample", v, samples + v * COLS, expected + v * ROWS)) return 1;
    }
    if (check("zero", 0u, input, bias)) return 1;
    for (unsigned c = 0; c < COLS; ++c) {
        input[c] = 1;
        for (unsigned r = 0; r < ROWS; ++r) want[r] = bias[r] + weights[r * COLS + c];
        if (check("basis", c, input, want)) return 1;
        input[c] = 0;
    }
    for (unsigned v = 0; v < 2u; ++v) {
        for (unsigned c = 0; c < COLS; ++c) input[c] = (v + c) % 2u ? INT8_MIN : INT8_MAX;
        for (unsigned r = 0; r < ROWS; ++r) {
            int64_t sum = bias[r];
            for (unsigned c = 0; c < COLS; ++c) sum += (int64_t)weights[r * COLS + c] * input[c];
            want[r] = (int32_t)sum;
        }
        if (check("extremes", v, input, want)) return 1;
    }
    printf("{\"status\":\"passed\",\"checkedOutputs\":%lu}\n", (unsigned long)(SAMPLES + COLS + 3u) * ROWS);
    return 0;
}
`].join("\n");
  return { source, coverage: { sampleVectors: samples, zeroVectors: 1, basisVectors: columns,
    extremeVectors: 2, vectors, outputs: vectors * rows } };
}
