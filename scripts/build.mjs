import { execFileSync } from "node:child_process";
import { copyFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
await rm(new URL("../dist/", import.meta.url), { recursive: true, force: true });
execFileSync(process.execPath, [tsc, "--project", "tsconfig.build.json"], { cwd: project, stdio: "inherit" });
for (const name of ["text-route-runtime.mjs", "text-route-context-runtime.mjs"]) {
  await copyFile(new URL("../src/" + name, import.meta.url), new URL("../dist/" + name, import.meta.url));
}
