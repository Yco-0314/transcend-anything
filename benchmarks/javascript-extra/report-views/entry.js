import { normalize } from "./labels.js";

export { title as reportTitle } from "./labels.js";

const menu = "Résumé";

export async function loadPreview() {
  const report = await import("./report-data.js");
  return normalize(`${menu}: ${report.label}`);
}

export async function loadSummary(customPath) {
  const report = await import("./report-data.js");
  const summary = customPath ? await import(customPath) : report;
  return summary.summary;
}
