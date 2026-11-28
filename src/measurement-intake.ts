import {digestImprovement as sha} from "./improvement-store.ts";
import {digest,fields,integer,label,list,parse} from "./probe-input.ts";

type Reading = {targetSha256:string;profileSha256:string|null;evidenceSha256:string;measured:number|null;unit:string};
type IntakeRow = {targetSha256:string;profileSha256:string;evidenceSha256:string;measured:number};

export const intakeLimit = 2 << 20;

export function bindMeasurementIntake(c: Reading, raw: Buffer, checksum: string) {
  const intakeSha256 = digest(checksum);
  if (sha(raw) !== intakeSha256) throw new Error("Measurement intake digest differs.");
  const input = fields(parse(raw,"measurement intake"),["schemaVersion","unit","observations"]);
  if (input.schemaVersion !== 1 || label(input.unit,"intake unit") !== c.unit) {
    throw new Error("Measurement intake version or unit differs.");
  }
  let match: IntakeRow | undefined;
  const seen = new Set<string>();
  for (const value of list(input.observations,0,4096,"intake observations")) {
    const row = fields(value,["targetSha256","evidenceSha256","measured","profileSha256"]);
    const entry = {targetSha256:digest(row.targetSha256),evidenceSha256:digest(row.evidenceSha256),
      profileSha256:digest(row.profileSha256),measured:integer(row.measured,-1_000_000_000,1_000_000_000,"intake reading")};
    if (seen.has(entry.evidenceSha256)) throw new Error("Duplicate measurement evidence in intake.");
    seen.add(entry.evidenceSha256);
    if (entry.evidenceSha256 === c.evidenceSha256) match = entry;
  }
  function resolve() {
    if (!match) return "missing-observation";
    if (match.targetSha256 !== c.targetSha256 || match.measured !== c.measured) return "different-reading";
    if (c.profileSha256 !== null && match.profileSha256 !== c.profileSha256) return "conflicting-profile";
    return "bound";
  }
  const status = resolve();
  return {intakeSha256,status,claimedProfileSha256:c.profileSha256,recordedProfileSha256:match?.profileSha256 ?? null,
    effectiveProfileSha256:status === "bound" ? match!.profileSha256 : null};
}
