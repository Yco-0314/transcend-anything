import type { RouteRow } from "./text-route-input.ts";

export const routeFileLimit = 8 * 1024 * 1024;
export const routeRowLimit = 8192;
export const routeLabelLimit = 256;
// A single input byte can expand to a six-byte JSON escape. Each row also has a queue key and quotation marks.
const maxLabelFieldBytes = Buffer.byteLength(',"queue":""') + 6 * routeLabelLimit;
export const pendingTrainingLimit = routeFileLimit + routeRowLimit * maxLabelFieldBytes;

type Reason = "training-byte-limit" | "training-row-limit" | "training-queue-limit" | "model-source-byte-limit";
export class TextRouteCapacityError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason, message: string) {
    super(message);
    this.reason = reason;
  }
}

export function checkTrainingBytes(raw: Buffer, rows: RouteRow[], pending: boolean) {
  if (raw.length <= routeFileLimit) return;
  if (pending && raw.length <= pendingTrainingLimit) {
    const labels = rows.reduce((sum, row) => sum + Buffer.byteLength(',"queue":' + JSON.stringify(row.queue)), 0);
    if (raw.length - labels <= routeFileLimit) return;
  }
  throw new TextRouteCapacityError("training-byte-limit", "Cumulative training data exceeds the 8 MiB ticket budget.");
}
