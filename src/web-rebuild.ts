import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { checkStudy, mergeStudies, parseStudy, studyMachine, type Study } from "./web-study.ts";

const maxStudyBytes = 2 * 1024 * 1024;
const maxHtmlBytes = 8 * 1024 * 1024;
const manifestLimit = 16 * 1024;
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const compact = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");

const style = `
:root{color-scheme:light dark;font-family:Inter,system-ui,sans-serif}
body{margin:0;background:Canvas;color:CanvasText}
main{max-width:38rem;margin-inline:auto;padding:clamp(1rem,4vw,3rem);overflow-wrap:anywhere}
h1{font-size:clamp(1.55rem,4vw,2.2rem);margin:0 0 .75rem}
p{line-height:1.6;white-space:pre-wrap}
#actions{display:flex;flex-wrap:wrap;gap:.75rem;margin-block-start:1.25rem}
button{font:inherit;max-width:100%;padding:.6rem .9rem;min-height:44px;border:1px solid ButtonText;border-radius:.35rem}
button:focus-visible{outline:2px solid Highlight;outline-offset:3px}
`;

function renderHtml(title: string, states: ReturnType<typeof studyMachine>["states"]) {
  const model = JSON.stringify({ title, states: states.map(({ view, transitions }) => ({
    view, transitions: [...transitions],
  })) }).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  const script = `"use strict";
const project = ${model};
document.title = project.title;
const heading = document.querySelector("h1");
const status = document.querySelector("[role=status]");
const controls = document.querySelector("#actions");
const unobserved = document.querySelector("#unobserved");
let active = 0;
function render(focusedLabel) {
  const state = project.states[active];
  const transitions = new Map(state.transitions);
  heading.textContent = state.view.heading;
  status.textContent = state.view.status;
  unobserved.hidden = true;
  let restore = null;
  const buttons = state.view.buttons.map(({label, enabled}) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.disabled = !enabled;
    if (enabled && label === focusedLabel) restore = button;
    button.addEventListener("click", () => {
      const next = transitions.get(label);
      if (next === undefined) {
        unobserved.hidden = false;
        return;
      }
      active = next;
      render(label);
    });
    return button;
  });
  controls.replaceChildren(...buttons);
  if (focusedLabel !== undefined) (restore ?? heading).focus();
}
render();
`;
  const integrity = (value: string) => createHash("sha256").update(value).digest("base64");
  // The policy allows the exact generated script and stylesheet without external resources.
  // https://www.w3.org/TR/CSP3/#match-element-to-source-list
  const policy = `default-src 'none'; script-src 'sha256-${integrity(script)}'; style-src 'sha256-${integrity(style)}'; base-uri 'none'; form-action 'none'`;
  return Buffer.from(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title></title>
<style>${style}</style>
</head>
<body>
<main>
<h1 tabindex="-1"></h1>
<p role="status"></p>
<div id="actions"></div>
<p id="unobserved" aria-live="polite" hidden>This action was not observed from this view.</p>
</main>
<script>${script}</script>
</body>
</html>
`);
}

function compile(study: Study) {
  const evidence = compact(study);
  if (evidence.length > maxStudyBytes) throw new Error("Combined web study exceeds the evidence byte budget.");
  const { states, coverage, history } = studyMachine(study);
  const html = renderHtml(study.title, states);
  if (html.length > maxHtmlBytes) throw new Error("Generated page exceeds its byte budget.");
  return { study, evidence, states, html, coverage, history, evidenceSha256: sha256(evidence), htmlSha256: sha256(html) };
}

function assemble(input: Buffer, previous?: Buffer) {
  const parent = previous ? compile(parseStudy(previous)) : undefined;
  const output = compile(mergeStudies(parent?.study, parseStudy(input)));
  const build = {
    schemaVersion: 1, method: output.history ? "visible-web-machine@2" : "visible-web-machine@1",
    status: output.coverage.unobservedTransitions === 0 ? "ready" : "partial",
    inputSha256: sha256(input), evidenceSha256: output.evidenceSha256, htmlSha256: output.htmlSha256,
    parent: parent ? { evidenceSha256: parent.evidenceSha256, htmlSha256: parent.htmlSha256 } : null,
    coverage: output.coverage,
    ...(output.history ? { history: output.history } : {}),
  };
  return { build, ...output };
}

async function readBuild(directory: string) {
  const runDirectory = await realpath(directory);
  const [manifest, input, page] = await Promise.all([
    readBounded(join(runDirectory, "build.json"), manifestLimit),
    readBounded(join(runDirectory, "input.json"), maxStudyBytes),
    readBounded(join(runDirectory, "index.html"), maxHtmlBytes),
  ]);
  const stored = JSON.parse(manifest.toString("utf8"));
  if (stored === null || typeof stored !== "object" || stored.schemaVersion !== 1
      || (stored.method !== "visible-web-machine@1" && stored.method !== "visible-web-machine@2")) {
    throw new Error("Invalid web build manifest.");
  }
  const parent = stored.parent === null ? undefined : await readBounded(join(runDirectory, "parent.json"), maxStudyBytes);
  const rebuilt = assemble(input, parent);
  if (!manifest.equals(compact(rebuilt.build)) || !page.equals(rebuilt.html)) {
    throw new Error("Archived web build differs from its observation evidence.");
  }
  return { runDirectory, ...rebuilt };
}

export async function buildWeb(workspace: string, inputPath: string, parentDirectory?: string) {
  const input = await readBounded(inputPath, maxStudyBytes);
  const parent = parentDirectory ? (await readBuild(parentDirectory)).evidence : undefined;
  const { build, html } = assemble(input, parent);
  const runDirectory = await writeLocalArchive(workspace, "web-build", {
    "input.json": input, "build.json": compact(build), "index.html": html,
    ...(parent ? { "parent.json": parent } : {}),
  });
  return { runDirectory, build };
}

export async function replayWeb(directory: string) {
  const { runDirectory, build } = await readBuild(directory);
  return { runDirectory, build };
}

export async function checkWeb(directory: string, expectedPath: string) {
  const { study, states, htmlSha256 } = await readBuild(directory);
  const bytes = await readBounded(expectedPath, maxStudyBytes);
  const expected = parseStudy(bytes);
  if (!expected.traces.length) throw new Error("Web verification requires at least one expected trace.");
  const cases = checkStudy(study, states, expected);
  return { schemaVersion: 1, status: cases.every(({ outcome }) => outcome === "matched") ? "passed" : "not-passed",
    htmlSha256, expectedSha256: sha256(bytes), cases };
}
