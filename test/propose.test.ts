import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";

function runProposal(candidate: string) {
  const fakeBin = mkdtempSync(join(tmpdir(), "transcend-test-bin-"));
  try {
    const trace = join(fakeBin, "candidate-path.txt");
    writeFileSync(join(fakeBin, "codex"), [
      "#!/bin/sh",
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "-o" ]; then',
      '    /bin/cat >/dev/null',
      '    printf \'%s\' "$2" > "$CANDIDATE_TRACE"',
      '    printf \'%s\' "$CANDIDATE_REPLY" > "$2"',
      "    exit $?",
      "  fi",
      "  shift",
      "done",
      "exit 2",
      "",
    ].join("\n"), { mode: 0o700 });
    const proposalModule = JSON.stringify(new URL("../src/propose.ts", import.meta.url).href);
    const result = spawnSync(process.execPath, [
      "--input-type=module",
      "--eval",
      `import { propose } from ${proposalModule};
       const candidate = await propose({ namedReexports: false }, ["Missing named re-export"]);
       console.log(JSON.stringify(candidate));`,
    ], {
      encoding: "utf8",
      timeout: 5_000,
      env: {
        ...process.env,
        PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
        CANDIDATE_REPLY: candidate,
        CANDIDATE_TRACE: trace,
      },
    });
    const directoryRemoved = existsSync(trace) && !existsSync(dirname(readFileSync(trace, "utf8")));
    return { ...result, directoryRemoved };
  } finally {
    rmSync(fakeBin, { recursive: true, force: true });
  }
}

test("propose returns the policy supplied by Codex", () => {
  const result = runProposal('{"namedReexports":true}');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { namedReexports: true });
  assert.ok(result.directoryRemoved);
});

test("propose rejects a candidate with an extra setting and removes temporary files", () => {
  const result = runProposal('{"namedReexports":true,"unexpected":true}');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid policy candidate/i);
  assert.ok(result.directoryRemoved);
});
