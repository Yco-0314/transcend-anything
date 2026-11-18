import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parseExactIntegerJson } from "./exact-integer-json.ts";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";
import { resolveInt8Network } from "./int8-network-calibration.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";

const packetLimit = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function build(packet: Buffer) {
  const { program, report } = resolveInt8Network(parseExactIntegerJson(utf8.decode(packet), "int8 network packet"));
  const files: Record<string, string> = { "report.json": encodeImprovement(report) };
  if (program) {
    files["network.c"] = program.source;
    files["verify.c"] = program.verifier;
  }
  const receipt = encodeImprovement({ schemaVersion: 1, method: "int8-network@1", packetSha256: digestImprovement(packet),
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, digestImprovement(bytes)])) });
  return { report, receipt, files };
}

export async function generateInt8Network(workspace: string, path: string) {
  const packet = await readBounded(path, packetLimit);
  const { report, receipt, files } = build(packet);
  const runDirectory = await writeLocalArchive(workspace, "int8-network", { "packet.json": packet, "receipt.json": receipt, ...files });
  return { runDirectory, receiptSha256: digestImprovement(receipt), report };
}

export async function replayInt8Network(path: string, checksum: string) {
  if (!/^[0-9a-f]{64}$/u.test(checksum)) throw new Error("Invalid network receipt SHA-256.");
  const runDirectory = await realpath(path);
  const saved = await readBounded(join(runDirectory, "receipt.json"), 2048);
  if (digestImprovement(saved) !== checksum) throw new Error("Network receipt SHA-256 differs.");
  const packet = await readBounded(join(runDirectory, "packet.json"), packetLimit);
  if (digestImprovement(packet) !== JSON.parse(saved.toString("utf8")).packetSha256) throw new Error("Network packet SHA-256 differs.");
  const { report, receipt, files } = build(packet);
  if (!saved.equals(Buffer.from(receipt))) throw new Error("Network receipt differs from reconstructed result.");
  for (const [name, text] of Object.entries(files)) {
    const bytes = Buffer.from(text);
    if (!(await readBounded(join(runDirectory, name), bytes.length)).equals(bytes)) throw new Error("Network replay differs in " + name + ".");
  }
  if (report.status !== "passed") {
    for (const name of ["network.c", "verify.c"]) {
      const info = await lstat(join(runDirectory, name)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (info) throw new Error("Unexpected source in unqualified network archive: " + name);
    }
  }
  return { runDirectory, receiptSha256: checksum, report };
}
