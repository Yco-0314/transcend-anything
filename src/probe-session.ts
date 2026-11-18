import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { digestImprovement as sha, encodeImprovement as encode } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { answerOf, catalogOf, confirmationOf, confirmedCounts, digest, emptyHistory, historyOf, limits, parse, taskOf } from "./probe-input.ts";
import { verifyProbePanel } from "./probe-verification.ts";
import { planGuaranteed, type PolicyRevision } from "./probe-policy.ts";
import { planProbe } from "./probe-planner.ts";
import { openCheckedPolicy, producerFiles, readCheckedEvidence } from "./probe-witness.ts";
import { planWitness } from "./probe-witness-plan.ts";

type Base = { catalog: Buffer; task: Buffer; prior: Buffer; check?: Awaited<ReturnType<typeof readCheckedEvidence>> };
type SessionRevision = PolicyRevision | 3;
const text = (value: unknown) => Buffer.from(encode(value));

function context(base: Base, meta: ReturnType<typeof catalogOf>, archivedRevision?: SessionRevision) {
  const task = taskOf(base.task);
  const revision = archivedRevision ?? (base.check ? 3 : task.strategy === "guaranteed" ? 2 : 1);
  if ((task.strategy === "checked") !== Boolean(base.check) || (revision === 3) !== Boolean(base.check)) {
    throw new Error("Use probe-plan-from-check with a checked task and its verified policy.");
  }
  if (revision === 2 && task.strategy !== "guaranteed") throw new Error("The revised probe planner requires a guaranteed task.");
  const history = historyOf(base.prior, meta);
  if (history.cases.some(row => row.caseId === task.caseId)) throw new Error("Probe case already appears in training history.");
  const lineage = base.check ? {policyCheckSha256:base.check.checksum,
    ...(base.check.producerSha256 ? {policyReceiptSha256:base.check.producerSha256} : {})} : {};
  const ids = {catalogSha256:meta.catalogSha256, taskSha256:sha(base.task), priorSha256:sha(base.prior), ...lineage};
  return {base,meta,task,history,ids,lineage,revision,counts:confirmedCounts(meta.catalog.candidates,history)};
}

type Context = ReturnType<typeof context>;
type Observation = {probe:string; outcome:string};

function decision(ctx: Context, obs: Observation[], branch?: ReturnType<typeof planGuaranteed>["cursor"]) {
  const {catalog} = ctx.meta;
  const {strategy, budget} = ctx.task;
  if (strategy === "checked") return {plan:planWitness(catalog,obs,ctx.counts,budget,ctx.base.check!.tree),cursor:null};
  if (strategy === "guaranteed") return planGuaranteed(catalog,obs,ctx.counts,budget,ctx.revision === 1 ? 1 : 2,branch);
  return {plan:planProbe(catalog,obs,ctx.counts,strategy,budget),cursor:null};
}

function evaluate(ctx: Context, obs: Observation[], chain: string, branch?: ReturnType<typeof planGuaranteed>["cursor"]) {
  const {plan, cursor} = decision(ctx, obs, branch);
  const report = {schemaVersion:1, caseId:ctx.task.caseId, strategy:ctx.task.strategy, scopeSha256:ctx.meta.scopeSha256,
    catalogSha256:ctx.ids.catalogSha256, historicalCases:ctx.history.cases.length, observations:obs.length, ...ctx.lineage, ...plan};
  const reportBytes = text(report);
  const receipt = text({schemaVersion:1,method:`probe-plan@${ctx.revision}`,...ctx.ids,chain,reportSha256:sha(reportBytes)});
  return {report, reportBytes, receipt, receiptSha256:sha(receipt), chain, cursor};
}

function step(ctx: Context, state: ReturnType<typeof evaluate>, observations: Observation[], answer: Buffer) {
  const item = answerOf(answer);
  if (state.receiptSha256 !== item.planSha256 || state.report.next?.probe !== item.probe) {
    throw new Error("Answer belongs to a different plan or requested probe.");
  }
  observations.push({probe:item.probe,outcome:item.outcome});
  return evaluate(ctx,observations,sha(text([state.chain,sha(answer)])),state.cursor?.branches.get(item.outcome));
}

function reconstruct(base: Base, trail: string[], meta = catalogOf(base.catalog), revision?: SessionRevision) {
  const ctx = context(base,meta,revision);
  const observations = [...ctx.task.initialObservations];
  let state = evaluate(ctx, observations, sha(""));
  for (const raw of trail) {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > limits.answer) throw new Error("Invalid archived probe answer.");
    state = step(ctx,state,observations,Buffer.from(raw));
  }
  return {ctx,state,observations,trail};
}

type Session = ReturnType<typeof reconstruct>;
type Audit = ReturnType<typeof verifyProbePanel>;

function auditResult(session: Session, checks: Buffer, references: Buffer) {
  return verifyProbePanel(session.state.receiptSha256,session.ctx.meta,session.ctx.task.caseId,
    session.state.report.candidates,checks,references,session.ctx.revision,session.ctx.base.check?.checksum);
}

function planFiles(session: Session) {
  const {ctx,state,trail} = session;
  const answers = text(trail);
  if (answers.length > limits.trail) throw new Error("Probe answer archive exceeds its byte limit.");
  return {"catalog.json":ctx.base.catalog,"task.json":ctx.base.task,"prior.json":ctx.base.prior,"answers.json":answers,
    "report.json":state.reportBytes,"receipt.json":state.receipt,
    ...(ctx.base.check ? {"witness.json":ctx.base.check.witness,"policy-check.json":ctx.base.check.receipt,
      ...producerFiles(ctx.base.check.producer)} : {})};
}

async function publish(workspace: string, session: Session) {
  const runDirectory = await writeLocalArchive(workspace,"probe",planFiles(session));
  return {runDirectory,receiptSha256:session.state.receiptSha256,report:session.state.report};
}

export async function startProbe(workspace: string, catalogPath: string, taskPath: string, historyPath?: string) {
  const [catalog,task,history] = await Promise.all([readBounded(catalogPath,limits.catalog),readBounded(taskPath,limits.task),
    historyPath ? readBounded(historyPath,limits.history) : undefined]);
  const meta = catalogOf(catalog);
  const prior = history ?? emptyHistory(meta.scopeSha256);
  return publish(workspace,reconstruct({catalog,task,prior},[],meta));
}

export async function startCheckedProbe(workspace: string, directory: string, checksum: string, taskPath: string) {
  const [{catalog, prior, meta, check}, task] = await Promise.all([
    openCheckedPolicy(directory, checksum), readBounded(taskPath, limits.task)]);
  return publish(workspace, reconstruct({catalog, task, prior, check}, [], meta));
}

async function load(directory: string, checksum: string, embeddedAudit = false) {
  digest(checksum);
  const runDirectory = await realpath(directory);
  const get = (file: string, limit: number) => readBounded(join(runDirectory,file),limit);
  const receipt = await get(embeddedAudit ? "audit-receipt.json" : "receipt.json", limits.receipt);
  if (sha(receipt) !== checksum) throw new Error("Probe receipt SHA-256 differs.");
  const saved = parse(receipt,"probe receipt") as {method?:string; auditSha256?:string; policyCheckSha256?:string};
  const method = typeof saved?.method === "string" && /^(probe-plan|probe-audit|probe-learn)@([123])$/u.exec(saved.method);
  if (!method) throw new Error("Unsupported probe receipt.");
  const kind = method[1];
  const revision = Number(method[2]) as SessionRevision;
  const [catalog,task,prior,answers,reported] = await Promise.all([get("catalog.json",limits.catalog),get("task.json",limits.task),
    get("prior.json",limits.history),get("answers.json",limits.trail),get(embeddedAudit ? "audit-report.json" : "report.json",limits.report)]);
  const trail = parse(answers,"probe answers");
  if (!Array.isArray(trail) || trail.length > 127 || !text(trail).equals(answers)) throw new Error("Probe answer archive differs.");
  const meta = catalogOf(catalog);
  const base: Base = {catalog, task, prior};
  if (revision === 3) {
    base.check = await readCheckedEvidence(runDirectory,"policy-check.json",digest(saved.policyCheckSha256),meta,prior);
  }
  const session = reconstruct(base,trail,meta,revision);
  if (kind === "probe-plan") {
    if (!receipt.equals(session.state.receipt) || !reported.equals(session.state.reportBytes)) throw new Error("Probe plan replay differs.");
    return {runDirectory,session,audit:null,result:{runDirectory,receiptSha256:checksum,report:session.state.report}};
  }
  let audit: Audit | null = null;
  if (kind === "probe-audit" || saved.auditSha256 !== undefined) {
    const [checks,references] = await Promise.all([get("checks.json",limits.catalog),get("references.json",limits.catalog)]);
    audit = auditResult(session,checks,references);
    if (kind === "probe-audit") {
      const extended = await get("extended-catalog.json",limits.catalog);
      if (!receipt.equals(audit.receipt) || !reported.equals(audit.reportBytes) || !extended.equals(audit.catalogBytes)) {
        throw new Error("Probe audit replay differs.");
      }
      return {runDirectory,session,audit,result:{runDirectory,receiptSha256:checksum,report:audit.report}};
    }
    if (audit.receiptSha256 !== saved.auditSha256) throw new Error("Parent audit SHA-256 differs.");
  }
  const [current,confirmation,history] = await Promise.all([get("current.json",limits.history),
    get("confirmation.json",limits.answer),get("history.json",limits.history)]);
  const result = learn(session,current,confirmation,audit);
  if (!result.receipt.equals(receipt) || !result.reportBytes.equals(reported) || !result.historyBytes.equals(history)) {
    throw new Error("Probe history replay differs.");
  }
  return {runDirectory,session:null,audit:null,result:{runDirectory,receiptSha256:checksum,report:result.report}};
}

export async function replayProbe(directory: string, checksum: string) {
  return (await load(directory,checksum)).result;
}

export async function openRefutedProbeAudit(directory: string, checksum: string, embedded = false) {
  const {session, audit} = await load(directory, checksum, embedded);
  if (!session || audit?.report.status !== "refuted") throw new Error("Catalog extension requires a refuted probe audit.");
  return {meta:catalogOf(audit.catalogBytes), references:audit.references, observations:session.observations, report:audit.report,
    files:{...planFiles(session), "checks.json":audit.checks, "references.json":audit.references,
      "extended-catalog.json":audit.catalogBytes, "audit-receipt.json":audit.receipt, "audit-report.json":audit.reportBytes}};
}

async function readPlan(directory: string, checksum: string) {
  const {session,audit} = await load(directory,checksum);
  if (!session || audit) throw new Error("This operation needs a probe plan receipt.");
  return session;
}

export async function observeProbe(workspace: string,directory: string,checksum: string,answerPath: string) {
  const session = await readPlan(directory,checksum);
  const answer = await readBounded(answerPath,limits.answer);
  session.state = step(session.ctx,session.state,session.observations,answer);
  session.trail.push(answer.toString("utf8"));
  return publish(workspace,session);
}

export async function auditProbe(workspace: string, directory: string, checksum: string, path: string, referencePath: string) {
  const session = await readPlan(directory,checksum);
  const [checks,references] = await Promise.all([readBounded(path,limits.catalog),readBounded(referencePath,limits.catalog)]);
  const audit = auditResult(session,checks,references);
  const runDirectory = await writeLocalArchive(workspace,"probe-audit",{...planFiles(session),"checks.json":checks,
    "references.json":references,"extended-catalog.json":audit.catalogBytes,"report.json":audit.reportBytes,"receipt.json":audit.receipt});
  return {runDirectory,receiptSha256:audit.receiptSha256,report:audit.report};
}

function learn(session: Session, current: Buffer, confirmation: Buffer, audit: Audit | null) {
  if (audit && audit.report.status !== "supported") throw new Error("Probe learning requires a supported audit.");
  const {ctx,state} = session;
  if (state.report.status !== "identified") throw new Error("Probe history requires an individually identified candidate.");
  const reference = confirmationOf(confirmation);
  if (reference.caseId !== ctx.task.caseId || reference.candidate !== state.report.candidates[0]) {
    throw new Error("External confirmation does not match the identified case and candidate.");
  }
  const merged = historyOf(current,ctx.meta);
  const byCase = new Map(merged.cases.map(h=>[h.caseId,h]));
  for (const old of ctx.history.cases) {
    const row = byCase.get(old.caseId);
    if (!row || row.candidate !== old.candidate || row.confirmationSha256 !== old.confirmationSha256
        || row.catalogSha256 !== old.catalogSha256) throw new Error("Current probe history lost or changed an earlier case.");
  }
  const candidate = reference.candidate, caseId = reference.caseId, confirmationSha256 = sha(confirmation);
  const old = byCase.get(caseId);
  if (old && (old.candidate !== candidate || old.confirmationSha256 !== confirmationSha256
      || old.catalogSha256 !== ctx.meta.catalogSha256)) throw new Error("Conflicting confirmation for the same case ID.");
  if (!old) {
    if (merged.cases.length === limits.cases) throw new Error("Probe history case limit reached.");
    if (merged.cases.some(h=>h.confirmationSha256 === confirmationSha256)) throw new Error("Repeated probe confirmation.");
    merged.cases.push({caseId,candidate,catalogSha256:ctx.meta.catalogSha256,confirmationSha256});
  }
  // Sorting by case ID lets independent confirmations converge in either arrival order.
  merged.cases.sort((a,b) => a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0);
  const historyBytes = text(merged);
  if (historyBytes.length > limits.history) throw new Error("Probe history exceeds its byte limit.");
  const report = {schemaVersion:1,status:old ? "already-recorded" : "learned",caseId,candidate,
    scopeSha256:ctx.meta.scopeSha256,planSha256:state.receiptSha256,...ctx.lineage,...(audit ? {auditSha256:audit.receiptSha256} : {}),confirmationSha256,historySha256:sha(historyBytes),cases:merged.cases.length};
  const reportBytes = text(report);
  const receipt = text({schemaVersion:1,method:`probe-learn@${ctx.revision}`,planSha256:state.receiptSha256,...ctx.lineage,...(audit ? {auditSha256:audit.receiptSha256} : {}),currentSha256:sha(current),
    confirmationSha256,historySha256:report.historySha256,reportSha256:sha(reportBytes)});
  return {historyBytes,report,reportBytes,receipt};
}

export async function learnProbe(workspace: string, directory: string, checksum: string, path: string, currentPath?: string) {
  const {session,audit} = await load(directory,checksum);
  if (!session) throw new Error("Learning needs a probe plan or audit.");
  const [confirmation,current] = await Promise.all([readBounded(path,limits.answer),
    currentPath ? readBounded(currentPath,limits.history) : session.ctx.base.prior]);
  const out = learn(session,current,confirmation,audit);
  const runDirectory = await writeLocalArchive(workspace,"probe-history",{...planFiles(session),
    ...(audit ? {"checks.json":audit.checks,"references.json":audit.references} : {}),"confirmation.json":confirmation,
    "current.json":current,"history.json":out.historyBytes,"report.json":out.reportBytes,"receipt.json":out.receipt});
  return {runDirectory,receiptSha256:sha(out.receipt),report:out.report};
}
