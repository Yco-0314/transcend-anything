import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the CLI finds a named import and cites its source bytes", () => {
  const root = new URL("../fixtures/development/named-import/", import.meta.url);
  const source = readFileSync(new URL("entry.js", root));
  const result = spawnSync(process.execPath, [
    "src/cli.ts", "analyze", fileURLToPath(root)
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.provider, "ta-javascript@1");
  assert.equal(report.edges.length, 1);
  const [edge] = report.edges;
  assert.equal(edge.kind, "import");
  assert.equal(edge.file, "entry.js");
  assert.equal(edge.specifier, "./format.js");
  assert.equal(edge.imported, "format");
  assert.equal(edge.exported, null);
  assert.equal(edge.evidence.sha256, createHash("sha256").update(source).digest("hex"));
  assert.equal(source.subarray(edge.evidence.byteStart, edge.evidence.byteEnd).toString(), "format");
});

test("the CLI preserves an unresolved dynamic import as an unknown", () => {
  const root = fileURLToPath(new URL("../fixtures/holdout/dynamic-import/", import.meta.url));
  const result = spawnSync(process.execPath, ["src/cli.ts", "analyze", root], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.edges, []);
  assert.equal(report.unknowns.length, 1);
  const [unknown] = report.unknowns;
  const source = readFileSync(new URL("../fixtures/holdout/dynamic-import/entry.js", import.meta.url));
  assert.equal(unknown.reason, "dynamic-import-target");
  assert.equal(source.subarray(unknown.evidence.byteStart, unknown.evidence.byteEnd).toString(), "import(name)");
});
