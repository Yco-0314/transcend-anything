import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { prepareJavaScriptImprovement } from "../src/improvement-javascript.ts";
import { readArtifactCapture } from "../src/artifact-capture.ts";

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ta-improvement-javascript-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "ledger");
  const target = join(root, "Extracted Project");
  await Promise.all([mkdir(workspace), mkdir(target)]);
  const policyPath = join(workspace, "policy.json");
  await writeFile(policyPath, '{"namedReexports":false}\n');
  return { root, workspace, target, policyPath };
}

test("TA captures an extracted JavaScript tree and verifies its projector input", async (t) => {
  const { workspace, target, policyPath } = await scratch(t);
  const source = 'const icon = "📦";\nimport { item } from "./item.js";\n'
    + 'export { item as picked } from "./item.js";\n'
    + 'export const load = () => import("./item.js");\nthrow new Error("static analysis only");\n';
  await Promise.all([
    writeFile(join(target, "entry.js"), source),
    writeFile(join(target, "item.js"), 'export const item = "库存";\n'),
  ]);

  const { input, provenance } = await prepareJavaScriptImprovement(workspace, target, policyPath);
  assert.deepEqual(input.policy, { namedReexports: false });
  assert.equal(input.facts.provider, "ta-javascript@1");
  assert.equal(input.facts.sourceEvidenceId, provenance.evidenceId);
  assert.deepEqual(new Set(input.facts.links.map(({ kind }) => kind)), new Set(["import", "named-reexport", "dynamic-import"]));
  const bytes = Buffer.from(source);
  for (const link of input.facts.links) {
    assert.equal(link.file, "entry.js");
    assert.equal(link.specifier, "./item.js");
    assert.equal(link.evidence.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.match(bytes.subarray(link.evidence.byteStart, link.evidence.byteEnd).toString("utf8"), /item/u);
  }

  const runs = join(workspace, "runs");
  const [name, ...rest] = await readdir(runs);
  assert.deepEqual(rest, []);
  const { capture, evidence } = await readArtifactCapture(join(runs, name));
  assert.equal(evidence.artifactSha256, provenance.artifactSha256);
  assert.equal(capture.capability, "analyze-javascript-application");
  assert.equal(capture.artifact.kind, "directory");
  assert.deepEqual(provenance, {
    artifactSha256: capture.artifact.sha256,
    evidenceSha256: createHash("sha256").update(await readFile(join(runs, name, "evidence.json"))).digest("hex"),
    evidenceId: capture.evidenceId,
    provider: capture.provider,
  });
});

test("the same extracted tree at another path keeps its source identity", async (t) => {
  const { root, workspace, target, policyPath } = await scratch(t);
  await writeFile(join(target, "entry.js"), 'export const item = "portable";\n');
  const copy = join(root, "Copied Project");
  await cp(target, copy, { recursive: true });
  const original = await prepareJavaScriptImprovement(workspace, target, policyPath);
  const copied = await prepareJavaScriptImprovement(workspace, copy, policyPath);
  assert.equal(original.provenance.artifactSha256, copied.provenance.artifactSha256);
  await writeFile(join(copy, "entry.js"), 'export const item = "changed";\n');
  const changed = await prepareJavaScriptImprovement(workspace, copy, policyPath);
  assert.notEqual(changed.provenance.artifactSha256, original.provenance.artifactSha256);
});

test("JavaScript improvement requires an extracted regular directory separate from its capture archive", async (t) => {
  const { root, workspace, target, policyPath } = await scratch(t);
  const file = join(root, "index.js");
  await writeFile(file, "export const x = 1;\n");
  const linkedTree = join(root, "linked-tree");
  await symlink(target, linkedTree, "dir");
  await assert.rejects(prepareJavaScriptImprovement(workspace, file, policyPath), /extracted.*directory/i);
  await assert.rejects(prepareJavaScriptImprovement(workspace, linkedTree, policyPath), /extracted.*directory/i);
  await assert.rejects(prepareJavaScriptImprovement(workspace, root, policyPath), /capture archive/i);
  await assert.rejects(prepareJavaScriptImprovement(workspace, target, file), /JSON/i);
  assert.deepEqual(await readdir(workspace), ["policy.json"]);
});
