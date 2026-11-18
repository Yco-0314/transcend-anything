import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyRequiredFields } from "../scripts/verify-required-fields.mjs";
import { initializeImprovement, observeImprovement, runImprovement } from "../src/improvement.ts";
import { proposeRequiredImprovement } from "../src/improvement-required-proposal.ts";

test("operator can repair declared inventory fields with reviewed evidence and independently qualify the release", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-required-fields-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", workspace]);
  const cli = (args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "--workspace", workspace, ...args], { encoding: "utf8" });
  await verifyRequiredFields(workspace, (args: string[], code = 0) => {
    const run = cli(args);
    assert.equal(run.status, code, run.stderr || run.stdout);
    return code === 2 ? run.stderr : JSON.parse(run.stdout);
  });
  const duplicate = join(workspace, "duplicate.json");
  await writeFile(duplicate, '{"schemaVersion":1,"checks":[{"id":"serial","id":"region","kind":"required","field":"region"}]}');
  const rejected = cli(["improvement-propose", "inventory-required-fields", "--budget", "1", "--required-fields", duplicate]);
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /duplicate/iu);
});

test("a contradictory accepted live review vetoes a repair and corrections on frozen cases stay outside generation", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "ta-required-review-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", workspace]);
  const object = "intake";
  const source = { id: "source", field: "source", kind: "required" };
  const region = { id: "geography", field: "region", kind: "required" };
  const valid = { valid: true, failures: [] };
  const invalid = { valid: false, failures: ["geography"] };
  const held = { source: "suite", region: null };
  await initializeImprovement(workspace, object, {
    domain: "data-quality", artifact: { schemaVersion: 1, checks: [source] },
    cases: [{ id: "qualifier", input: held, expected: invalid }] });
  const declarations = join(workspace, "allow.json");
  await writeFile(declarations, JSON.stringify({ schemaVersion: 1, checks: [region] }));
  async function reviewed(input: unknown, expected: unknown, accepted: boolean) {
    const { id } = await runImprovement(workspace, object, input);
    await observeImprovement(workspace, object, id, { source: "operator", expected, baseline: { accepted, protectedPass: true } });
    return id;
  }
  const propose = () => proposeRequiredImprovement(workspace, object, 1, declarations);
  await reviewed(held, invalid, false);
  const ignored = await propose();
  assert.equal(ignored.status, "no-candidate");
  assert.deepEqual(ignored.generation.developmentRuns, []);
  const yes = await reviewed({ source: "optional", region: null }, valid, true);
  const no = await reviewed({ source: "required", region: null }, invalid, false);
  const conflict = await propose();
  assert.equal(conflict.status, "no-candidate");
  assert.deepEqual(conflict.generation.developmentRuns, [yes, no]);
});
