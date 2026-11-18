import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

type Objective = "normalize-title" | "format-tags";
type Suite = "visible" | "hidden";

interface FormatterCase {
  id: string;
  objective: Objective;
  suite: Suite;
  input: string | string[];
  expected: string;
}

const cases: readonly FormatterCase[] = [
  {
    id: "title-trim", objective: "normalize-title", suite: "visible",
    input: "   Quarterly Report   ", expected: "Quarterly Report",
  },
  {
    id: "title-collapse", objective: "normalize-title", suite: "visible",
    input: "  Quarterly\t report\n overview  ", expected: "Quarterly report overview",
  },
  {
    id: "title-unicode", objective: "normalize-title", suite: "hidden",
    input: " \u00a0库存\u3000📦\n —\tA/B!\u00a0", expected: "库存 📦 — A/B!",
  },
  {
    id: "title-blank", objective: "normalize-title", suite: "hidden",
    input: " \t \n ", expected: "",
  },
  {
    id: "tags-join", objective: "format-tags", suite: "visible",
    input: ["Draft", "In review"], expected: "Draft, In review",
  },
  {
    id: "tags-clean-and-dedupe", objective: "format-tags", suite: "visible",
    input: ["  News  ", "", "news", " Updates "], expected: "News, Updates",
  },
  {
    id: "tags-unicode-first-spelling", objective: "format-tags", suite: "hidden",
    input: ["βeta", "  ΒETA ", " Café ", "café", "", "  ", "Ops"], expected: "βeta, Café, Ops",
  },
  {
    id: "tags-blank-labels", objective: "format-tags", suite: "hidden",
    input: ["", "   ", "\t"], expected: "",
  },
  {
    id: "tags-empty", objective: "format-tags", suite: "hidden", input: [], expected: "",
  },
];

interface CaseResult {
  id: string;
  objective: Objective;
  suite: Suite;
  status: "passing" | "failing" | "invalid";
  pass: boolean;
  errors: string[];
}

const run = promisify(execFile);
const worker = `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { entry, name, input } = JSON.parse(readFileSync(0, "utf8"));
const formatter = await import(pathToFileURL(entry).href);
const value = await formatter[name](input);
process.stdout.write(JSON.stringify({ value }));
`;

async function score(directory: string, { id, objective, suite, input, expected }: FormatterCase): Promise<CaseResult> {
  const name = objective === "normalize-title" ? "normalizeTitle" : "formatTags";
  try {
    const execution = run(process.execPath, [
      "--permission", `--allow-fs-read=${directory}`, "--input-type=module", "-e", worker,
    ], { cwd: directory, env: {}, encoding: "utf8", timeout: 3_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
    execution.child.stdin?.on("error", () => {});
    execution.child.stdin?.end(JSON.stringify({ entry: join(directory, "entry.mjs"), name, input }));
    const { stdout } = await execution;
    const { value } = JSON.parse(stdout) as { value?: unknown };
    const pass = value === expected;
    const errors = pass ? [] : [`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(value)}.`];
    return { id, objective, suite, status: pass ? "passing" : "failing", pass, errors };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return { id, objective, suite, status: "invalid", pass: false, errors: [reason] };
  }
}

/** Compare two trusted local copies of the report formatter through its public entry point. */
export async function evaluateObject(baselineDirectory: string, candidateDirectory: string) {
  const [baselineRoot, candidateRoot] = await Promise.all([
    realpath(baselineDirectory), realpath(candidateDirectory),
  ]);
  const baseline: CaseResult[] = [];
  const candidate: CaseResult[] = [];
  let improvements = 0;
  let regressions = 0;
  let valid = true;

  for (const fixture of cases) {
    const [before, after] = await Promise.all([score(baselineRoot, fixture), score(candidateRoot, fixture)]);
    baseline.push(before);
    candidate.push(after);
    if (before.status === "invalid" || after.status === "invalid") {
      valid = false;
      continue;
    }
    if (!before.pass && after.pass) improvements += 1;
    if (before.pass && !after.pass) regressions += 1;
  }

  return { baseline, candidate, improvements, regressions, valid, eligible: valid && improvements > 0 && regressions === 0 };
}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const suiteSha256 = sha256(JSON.stringify(cases));

async function snapshot(source: string, destination: string) {
  await cp(source, destination, {
    recursive: true,
    filter: async (path) => {
      if (path !== source && basename(path) === ".git") return false;
      const entry = await lstat(path);
      if (!entry.isFile() && !entry.isDirectory()) {
        throw new Error(`Object snapshot input must contain regular files and directories: ${relative(source, path)}`);
      }
      return true;
    },
  });
}

async function sourceDigest(directory: string) {
  if (!(await lstat(directory)).isDirectory()) throw new Error("Object snapshot is not a directory.");
  const entries = (await readdir(directory, { withFileTypes: true, recursive: true })).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return { entry, path, name: relative(directory, path).split(sep).join("/") };
  }).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

  const manifest: [path: string, sha256: string | null][] = [];
  for (const { entry, path, name } of entries) {
    if (entry.isDirectory()) manifest.push([name, null]);
    else if (entry.isFile()) manifest.push([name, sha256(await readFile(path))]);
    else throw new Error(`Object snapshot contains a non-regular entry: ${name}`);
  }
  return sha256(JSON.stringify(manifest));
}

async function snapshotDigests(baseline: string, candidate: string) {
  const [baselineSourceSha256, candidateSourceSha256] = await Promise.all([
    sourceDigest(baseline), sourceDigest(candidate),
  ]);
  return { baselineSourceSha256, candidateSourceSha256 };
}

export async function archiveObjectTrial(project: string, baselineDirectory: string, candidateDirectory: string) {
  const [baseline, candidate] = await Promise.all([realpath(baselineDirectory), realpath(candidateDirectory)]);
  const runDirectory = resolve(project, "runs", `object-${randomUUID()}`);
  const snapshotBaseline = join(runDirectory, "baseline");
  const snapshotCandidate = join(runDirectory, "candidate");
  await mkdir(runDirectory, { recursive: true });
  await Promise.all([snapshot(baseline, snapshotBaseline), snapshot(candidate, snapshotCandidate)]);

  const digests = await snapshotDigests(snapshotBaseline, snapshotCandidate);
  const outcome = await evaluateObject(snapshotBaseline, snapshotCandidate);
  if (!isDeepStrictEqual(digests, await snapshotDigests(snapshotBaseline, snapshotCandidate))) {
    throw new Error("Object snapshot changed during the trial.");
  }
  const report = { candidateSource: "object" as const, runDirectory, suiteSha256, ...digests, ...outcome };
  await writeFile(join(runDirectory, "report.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}

export async function replayObjectTrial(directory: string) {
  const runDirectory = resolve(directory);
  const recorded = JSON.parse(await readFile(join(runDirectory, "report.json"), "utf8")) as
    Partial<Awaited<ReturnType<typeof archiveObjectTrial>>> | null;
  if (recorded?.candidateSource !== "object" || recorded.valid !== true) {
    throw new Error("Archive does not contain a completed object trial to replay.");
  }
  if (recorded.suiteSha256 !== suiteSha256) throw new Error("Object trial suite differs from the recorded trial.");

  const snapshotBaseline = join(runDirectory, "baseline");
  const snapshotCandidate = join(runDirectory, "candidate");
  const digests = await snapshotDigests(snapshotBaseline, snapshotCandidate);
  if (digests.baselineSourceSha256 !== recorded.baselineSourceSha256
    || digests.candidateSourceSha256 !== recorded.candidateSourceSha256) {
    throw new Error("Object snapshot differs from the recorded trial.");
  }
  const outcome = await evaluateObject(snapshotBaseline, snapshotCandidate);
  if (!isDeepStrictEqual(digests, await snapshotDigests(snapshotBaseline, snapshotCandidate))) {
    throw new Error("Object snapshot changed during replay.");
  }
  if (outcome.valid !== recorded.valid || outcome.eligible !== recorded.eligible
    || outcome.improvements !== recorded.improvements || outcome.regressions !== recorded.regressions
    || !isDeepStrictEqual(outcome.baseline, recorded.baseline) || !isDeepStrictEqual(outcome.candidate, recorded.candidate)) {
    throw new Error("Object trial replay differs from the recorded outcome.");
  }
  return { candidateSource: "object" as const, runDirectory, suiteSha256, ...digests, ...outcome, reproduced: true as const };
}
