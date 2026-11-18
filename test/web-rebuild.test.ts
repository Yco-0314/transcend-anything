import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const main = { heading: "Colour study", status: "Choose a colour.", buttons: [
  { label: "Red", enabled: true }, { label: "Blue", enabled: true }] };
const page = (status: string) => ({
  heading: main.heading, status, buttons: [{ label: "Back", enabled: true }, { label: "Already selected", enabled: false }],
});
const red = page("Ruby");
const blue = page("海蓝");
const packet = (traces: unknown[] = []) => ({ schemaVersion: 1, title: "Colour picker", initial: main, traces });
const step = (action: string, view = main) => ({ action, view });
const trace = (id: string, ...steps: ReturnType<typeof step>[]) => ({ id, steps });

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ta-web-rebuild-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (filename: string, value: unknown) => {
    const at = join(root, filename);
    await writeFile(at, JSON.stringify(value, null, 2) + "\n");
    return at;
  };
  const call = (args: string[], expected = 0) => {
    const result = spawnSync(process.execPath, [cli, "--workspace", root, ...args],
      { encoding: "utf8", timeout: 8_000 });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return expected === 2 ? result.stderr : JSON.parse(result.stdout);
  };
  return { root, write, call };
}

test("builds a deterministic standalone page and verifies it independently of the input path", async (t) => {
  const { root, write, call } = await workspace(t);
  const input = await write("study.json", packet([
    trace("blue-study", step("Blue", blue), step("Back")),
    trace("red-study", step("Red", red), step("Back")),
  ]));
  const first = call(["rebuild-web", input]);
  const second = call(["rebuild-web", input]);
  assert.deepEqual(first.build, second.build);
  assert.equal(first.build.status, "ready");
  assert.deepEqual(first.build.coverage, { states: 3, observedTransitions: 4, unobservedTransitions: 0, traces: 2 });
  const file = join(first.runDirectory, "index.html");
  const html = await readFile(file, "utf8");
  assert.match(html, /Content-Security-Policy/u);
  assert.match(html, /海蓝/u);
  assert.equal(createHash("sha256").update(html).digest("hex"), first.build.htmlSha256);
  await rm(input);
  const moved = join(root, "portable-candidate");
  await rename(first.runDirectory, moved);
  assert.deepEqual(call(["rebuild-web-replay", moved]).build, first.build);
  await writeFile(join(moved, "index.html"), html + "\n");
  assert.match(call(["rebuild-web-replay", moved], 2), /differs/u);
});

test("combines studied transitions on a new path and reports unknown actions separately", async (t) => {
  const { write, call } = await workspace(t);
  const study = await write("study.json", packet([trace("red-study", step("Red", red), step("Back"))]));
  const holdout = await write("holdout.json", packet([
    trace("unseen-combination", step("Red", red), step("Back"), step("Red", red)),
    trace("untaught", step("Blue", blue)),
  ]));
  const candidate = call(["rebuild-web", study]);
  assert.equal(candidate.build.status, "partial");
  const report = call(["rebuild-web-check", candidate.runDirectory, holdout], 1);
  assert.equal(report.status, "not-passed");
  assert.deepEqual(report.cases.map(({ outcome }) => outcome), ["matched", "unobserved"]);
  assert.deepEqual(report.cases.map(({ matchedSteps }) => matchedSteps), [3, 0]);
  assert.equal(report.cases[0].reusedStudySequence, false);
  const more = await write("more.json", packet([trace("blue-study", step("Blue", blue), step("Back"))]));
  const next = call(["rebuild-web", more, candidate.runDirectory]);
  assert.equal(next.build.parent.htmlSha256, candidate.build.htmlSha256);
  assert.equal(next.build.status, "ready");
  const improved = call(["rebuild-web-check", next.runDirectory, holdout]);
  assert.equal(improved.status, "passed");
  assert.deepEqual(improved.cases.map(({ outcome }) => outcome), ["matched", "matched"]);
});

test("rejects contradictory observations and safely encodes labels as text", async (t) => {
  const { root, write, call } = await workspace(t);
  const contradictory = await write("contradictory.json", packet([
    trace("red-a", step("Red", red)), trace("red-b", step("Red", blue)),
  ]));
  assert.match(call(["rebuild-web", contradictory], 2), /conflict/u);
  await assert.rejects(readdir(join(root, "runs")), { code: "ENOENT" });
  const sample = packet([trace("red-with-markup", step("Red", { ...red, status: "</script><b>as text</b>" }))]);
  const input = await write("literal.json", sample);
  const saved = call(["rebuild-web", input]);
  const html = await readFile(join(saved.runDirectory, "index.html"), "utf8");
  assert.equal(html.includes("</script><b>as text"), false);
  assert.match(html, /\\u003c\/script>/u);
});

test("does not treat whitespace aliases as different accessible buttons", async (t) => {
  const { write, call } = await workspace(t);
  const sample = packet();
  sample.initial = { ...main, buttons: [{ label: "View guide", enabled: true }, { label: " View  guide ", enabled: true }] };
  const path = await write("ambiguous.json", sample);
  assert.match(call(["rebuild-web", path], 2), /labels must be unique/u);
});

test("refines only the ambiguous view and retains previously observed paths through a reset", async (t) => {
  const { root, write, call } = await workspace(t);
  const pending = { heading: main.heading, status: "Pending", buttons: [{ label: "Confirm", enabled: true }] };
  const redRoute = [step("Red", pending), step("Confirm", red), step("Back")];
  const blueRoute = [step("Blue", pending), step("Confirm", blue), step("Back")];
  const seed = await write("study.json", packet([trace("red-study", ...redRoute)]));
  const baseline = call(["rebuild-web", seed]);
  assert.equal(baseline.build.method, "visible-web-machine@1");
  const update = await write("update.json", packet([trace("blue-study", ...blueRoute)]));
  const expected = await write("verify.json", packet([
    trace("red-then-blue", ...redRoute, ...blueRoute), trace("blue-then-red", ...blueRoute, ...redRoute),
  ]));
  assert.equal(call(["rebuild-web-check", baseline.runDirectory, expected], 1).cases[0].matchedSteps, 3);
  const revision = call(["rebuild-web", update, baseline.runDirectory]);
  assert.equal(revision.build.method, "visible-web-machine@2");
  assert.deepEqual(revision.build.history, { maxEvents: 1, refinedViews: 1 });
  assert.deepEqual(revision.build.coverage, { states: 5, observedTransitions: 6, unobservedTransitions: 0, traces: 2 });
  assert.equal(revision.build.parent.htmlSha256, baseline.build.htmlSha256);
  const verification = call(["rebuild-web-check", revision.runDirectory, expected]);
  assert.deepEqual(verification.cases.map(({ outcome, matchedSteps, reusedStudySequence }) =>
    [outcome, matchedSteps, reusedStudySequence]), [["matched", 6, false], ["matched", 6, false]]);
  const copied = join(root, "copied-revision");
  await rename(revision.runDirectory, copied);
  await rm(baseline.runDirectory, { recursive: true });
  assert.deepEqual(call(["rebuild-web-replay", copied]).build, revision.build);
});

test("keeps enough preceding context to distinguish a common intermediate step", async (t) => {
  const { write, call } = await workspace(t);
  const screen = (status: string, label: string) => ({
    heading: main.heading, status, buttons: [{ label, enabled: true }],
  });
  const pending = screen("Pending", "Next");
  const review = screen("Review", "Confirm");
  const route = (color: string, result: typeof red) => [step(color, pending), step("Next", review),
    step("Confirm", result), step("Back")];
  const first = route("Red", red);
  const second = route("Blue", blue);
  const source = await write("study.json", packet([trace("red-study", ...first), trace("blue-study", ...second)]));
  const revision = call(["rebuild-web", source]);
  assert.deepEqual(revision.build.history, { maxEvents: 2, refinedViews: 2 });
  const expected = await write("check.json", packet([trace("unseen-loop", ...second, ...first, ...second)]));
  assert.equal(call(["rebuild-web-check", revision.runDirectory, expected]).cases[0].matchedSteps, 12);
});
