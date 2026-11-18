import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { verifyProductionControls } from "../scripts/verify-production-controls.mjs";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("a correction withdraws a jointly activated dependency and prevents reactivation", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "ta-group-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await verifyProductionControls(scratch, (args: string[]) => spawnSync(process.execPath, [cli, ...args],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }));
});

test("correcting a pre-group parent suspends the unqualified fallback and restores it portably", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "ta-group-ancestor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const restored = join(root, "restored");
  await mkdir(restored);
  for (const dir of [root, restored]) execFileSync("git", ["init", "--quiet", dir]);
  const code = (body: string) => ({ entrypoint: "run", source: "export const run = " + body });
  const verdict = (accepted: boolean) => ({ accepted, protectedPass: true });
  function call(args: string[], expected = 0, cwd = root) {
    const result = spawnSync(process.execPath, [cli, "--workspace", cwd, ...args],
      { encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
    if (result.status !== expected) throw new Error(result.stderr || result.error?.message || result.stdout);
    return expected === 2 && result.stderr ? result.stderr : JSON.parse(result.stdout);
  }
  async function packet(name: string, value: unknown) {
    const path = join(root, name + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  }
  const seed = call(["improvement-init", "upstream", await packet("init-a", {
    domain: "coding", artifact: code("() => 0"),
    cases: [{ id:"one",input:{n:1,id:"suite-one"},expected:1 }, { id:"two",input:{n:2,id:"suite-two"},expected:2 }],
  })]).release.id;
  const down = call(["improvement-init", "downstream", await packet("init-b", {
    domain: "coding", artifact: code('() => "pending"'), cases: [{ id:"b", input:4, expected:"ready" }],
  })]).release.id;
  const development = call(["improvement-run", "upstream", await packet("dev", {n:1,id:"dev"})]);
  call(["improvement-feedback", "upstream", development.id, await packet("label", {
    baseline: verdict(false), source:"review", expected:1,
  })]);
  const first = call(["improvement-trial", "upstream", await packet("first", {
    parent:seed, developmentRuns:[development.id], artifact:code("({n}) => n===1 ? 1 : 0"),
  })]);
  const parent = call(["improvement-promote", "upstream", first.id]).release.id;
  const u = call(["improvement-trial", "upstream", await packet("up", {
    parent, developmentRuns:[], artifact:code("({n}) => n"),
  })]);
  const d = call(["improvement-trial", "downstream", await packet("down", {
    parent:down, developmentRuns:[], artifact:code('(n) => (n===2 || n===4) ? "ready" : "pending"'),
  })]);
  const overlap = call(["improvement-group-promote", await packet("overlap", { group:"approval", members:[
    {objectId:"upstream",trialId:u.id},{objectId:"downstream",trialId:d.id}],
    cases:[{id:"same-downstream",input:{n:4,id:"new-pipeline-input"},expected:"ready"}],
  })], 2);
  if (!/independent at every stage/i.test(overlap.details ?? overlap)) throw new Error("Reused a downstream qualification input.");
  const group = call(["improvement-group-promote", await packet("group", { group:"approval", members:[
    {objectId:"upstream",trialId:u.id},{objectId:"downstream",trialId:d.id}],
    cases:[{id:"pair",input:{n:2,id:"pair"},expected:"ready"}],
  })]);
  call(["improvement-correct","upstream",development.id,await packet("correct", {baseline:verdict(true),source:"correction",expected:0})]);
  const input = await packet("group-run", {n:2,id:"fresh"});
  const suspended = call(["improvement-group-run","approval",input], 2);
  if (!/suspended/i.test(suspended)) throw new Error(suspended);
  const archive = join(root,"workspace.bundle");
  const saved = call(["improvement-workspace-export",archive]);
  call(["improvement-workspace-import",archive,saved.sha256], 0, restored);
  if (!/suspended/i.test(call(["improvement-group-restore","approval",group.id], 2, restored))) throw new Error("Restored an invalidated group.");
  const newUp = call(["improvement-trial","upstream",await packet("new-up", {
    parent:seed, developmentRuns:[], artifact:code("({n}) => Math.min(n,2)"),
  })], 0, restored);
  const newDown = call(["improvement-trial","downstream",await packet("new-down", {
    parent:down, developmentRuns:[], artifact:code('(n) => n>=2 ? "ready" : "pending"'),
  })], 0, restored);
  const replacement = call(["improvement-group-promote",await packet("new-group", {group:"approval",members:[
    {objectId:"upstream",trialId:newUp.id},{objectId:"downstream",trialId:newDown.id}],
    cases:[{id:"requalified",input:{n:2,id:"another-heldout"},expected:"ready"}],
  })], 0, restored);
  if (call(["improvement-group-run","approval",input], 0, restored).output !== "ready") throw new Error("Failed to requalify group.");
  call(["improvement-group-rollback","approval"], 0, restored);
  if (!/suspended/i.test(call(["improvement-group-run","approval",input], 2, restored))) throw new Error("Ran an unqualified parent after rollback.");
  call(["improvement-group-requalify","approval",replacement.id], 0, restored);
  call(["improvement-group-restore","approval",replacement.id], 0, restored);
  if (call(["improvement-group-run","approval",input], 0, restored).output !== "ready") throw new Error("Failed to restore the requalified group.");
});

test("a later group cannot gain a fresh pipeline case by dropping a previously approved result", async (t) => {
  const assert = (await import("node:assert/strict")).default;
  const { execFileSync } = await import("node:child_process");
  const { initializeImprovement, trialImprovement } = await import("../src/improvement.ts");
  const { promoteImprovementGroup } = await import("../src/improvement-governance.ts");
  const root = await mkdtemp(join(tmpdir(), "ta-group-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root]);
  const code = (body: string) => ({ entrypoint: "run", source: "export const run = " + body });
  const a = await initializeImprovement(root, "a", { domain: "coding", artifact: code("() => 0"),
    cases: [{ id: "a1", input: { n: 1 }, expected: 1 }, { id: "a2", input: { n: 2 }, expected: 2 }] });
  const b = await initializeImprovement(root, "b", { domain: "coding", artifact: code('() => "pending"'),
    cases: [{ id: "b1", input: 8, expected: "ready" }, { id: "b2", input: 9, expected: "priority" }] });
  async function trials(parentA: string, parentB: string, bodyA: string, bodyB: string) {
    const one = await trialImprovement(root, "a", { parent: parentA, artifact: code(bodyA), developmentRuns: [] });
    const two = await trialImprovement(root, "b", { parent: parentB, artifact: code(bodyB), developmentRuns: [] });
    assert.equal(one.status, "ready");
    assert.equal(two.status, "ready");
    return [{ objectId: "a", trialId: one.id }, { objectId: "b", trialId: two.id }];
  }
  const first = await trials(a.release.id, b.release.id, "({n}) => n===1 ? 1 : 0",
    'n => n===1 || n===8 ? "ready" : "pending"');
  const alpha = { id: "alpha", input: { n: 1, name: "alpha" }, expected: "ready" };
  const approved = await promoteImprovementGroup(root, { group: "pipeline", members: first, cases: [alpha] });
  assert.equal(approved.status, "ready");
  const second = await trials(approved.members[0].release, approved.members[1].release,
    '({n,name}) => name==="alpha" ? 0 : n',
    'n => n===1 || n===8 ? "ready" : n===2 || n===9 ? "priority" : "pending"');
  await assert.rejects(promoteImprovementGroup(root, { group: "pipeline", members: second, cases: [alpha] }), /fresh pipeline holdouts/i);
  const rejected = await promoteImprovementGroup(root, { group: "pipeline", members: second,
    cases: [{ id: "beta", input: { n: 2, name: "beta" }, expected: "priority" }] });
  assert.equal(rejected.status, "invalid");
  assert.match(rejected.details!, /regresses an approved historical pipeline result/i);
});
