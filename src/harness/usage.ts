import { existsSync, readFileSync } from 'node:fs';
import { duration, traceId, UsageDiagnostics } from './usage-diagnostics.js';
import { JsonWriter } from './json-writer.js';
import { UsageRequests } from './usage-requests.js';
import { mainTools } from './main-tools.js';
import { z } from 'zod';
import { agentRole, modelSchema } from '../shared/model-contract.js';
import { type TokenUsage, type TransportFailure } from '../shared/errors.js';
import { gateIssues, safeAttempt, safeFailureCode, safeRetryDelay, safeTransport } from '../shared/model-diagnostics.js';
import type { UsageEvent } from './models.js';

const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const count = z.int().nonnegative();
const counters = z.object({
  calls: count, failed: count, missing: count, retries:count.default(0),
  uncached: count, cacheRead: count, cacheWrite: count, unclassified: count,
  output: count, totalTokens: count,
  retryTokens:count.default(0),retryUncached:count.default(0),
  singleCalls:count.default(0),singleToolChanges:count.default(0),singleUncached:count.default(0),singleRead:count.default(0),
  layoutSwitches:count.default(0),
  prefixChecks:count.default(0),prefixChanges:count.default(0),
  prefixToolChanges:count.default(0),prefixResets:count.default(0),
  prefixHeadChanges:count.default(0),prefixTailChanges:count.default(0),prefixFirst:count.default(0),
  reasoningTokens:count.default(0),splitOutput:count.default(0),splitCalls:count.default(0),
  overlapSamples:count.default(0),failedMissing:count.default(0),
});
const dimensions = z.object({
  role: agentRole.or(z.literal('mention')), // Read historical usage only.
  task:z.enum(['chat','accepted','finished','full']).optional(),
  bridge:modelSchema.shape.provider.optional(), provider: modelSchema.shape.provider, model: z.string().max(200),
  gateGroup: z.string().regex(/^[0-9a-f]{12}$/).optional(),
});
const row = dimensions.extend(counters.shape);
const stored = z.object({
  version: z.literal(1), day: z.string(), today: z.array(row), all: z.array(row),
});
type Row = z.infer<typeof row>;
type Counts = z.infer<typeof counters>;
type FailureSample = {
  failureCode?:string;
  gateIssue?:string;
  transport?:TransportFailure;
  retryDelayMs?:number;
  retryCause?:string;
  attempt?:number;
};
type Sample = Row & FailureSample & { turnId?:string; time: number; durationMs: number; routing?:UsageEvent['routing']; historyPrefix?:UsageEvent['historyPrefix']; voiceDeclared?:boolean };

// Only built-in display titles belong in console snapshots. A tool ID can
// contain a private extension or service name, even if the call never ran.
const toolTitles = new Map(Object.entries(mainTools.titles()));
function displayPrefix(prefix: NonNullable<UsageEvent['historyPrefix']>) {
  const label = (name:string) => {
    const title = toolTitles.get(name);
    return title && title !== name ? title : '其他工具';
  };
  const {added,removed,...rest}=prefix;
  return {...rest,...(added && {added:added.map(label)}),...(removed && {removed:removed.map(label)})};
}

function empty(): Counts {
  return { calls: 0, failed: 0, missing: 0, retries:0, uncached: 0, cacheRead: 0, cacheWrite: 0,
    singleCalls:0,singleToolChanges:0,singleUncached:0,singleRead:0,layoutSwitches:0,
    unclassified: 0, output: 0, totalTokens: 0, retryTokens:0, retryUncached:0, prefixChecks:0, prefixChanges:0,
    prefixToolChanges:0,prefixResets:0,prefixHeadChanges:0,prefixTailChanges:0,prefixFirst:0,reasoningTokens:0,splitOutput:0,splitCalls:0,overlapSamples:0,failedMissing:0 };
}

function increment(dest: Counts, delta: Counts) {
  for (const key of Object.keys(counters.shape) as (keyof Counts)[]) dest[key] += delta[key];
}

function measure(usage: TokenUsage | undefined, failed: boolean): Counts {
  const result = { ...empty(), calls: 1, failed: Number(failed),overlapSamples:1,failedMissing:Number(!!failed && !usage) };
  if (!usage) return { ...result, missing: 1 };
  const { input, output, cacheRead = 0, cacheWrite = 0 } = usage;
  const split = usage.cacheReported ?? (usage.cacheRead !== undefined);
  result.uncached = split ? input : 0;
  result.unclassified = split ? 0 : input;
  result.cacheRead = cacheRead;
  result.cacheWrite = cacheWrite;
  result.output = output;
  const reasoning=usage.reasoningTokens;
  if (reasoning!==undefined && Number.isSafeInteger(reasoning) && reasoning>=0 && reasoning<=output) {
    result.reasoningTokens=reasoning;
    result.splitOutput=output;
    result.splitCalls=1;
  }
  result.totalTokens = usage.totalTokens ?? input + output + cacheRead + cacheWrite;
  return result;
}

function summary<T extends Counts>(stats: T) {
  const known = stats.uncached + stats.cacheRead + stats.cacheWrite;
  return { ...stats, inputTokens: known + stats.unclassified, hitRate: known ? stats.cacheRead / known : null };
}

// Diagnostic labels are scoped to the lifetime of the in-memory row.
const reasons=new WeakMap<Row,Record<string,number>>();
function report(rows: Row[]) {
  const total = empty();
  for (const item of rows) increment(total, item);
  return { ...summary(total), rows: rows.map(item => ({...summary(item),...(reasons.has(item) && {failures:{...reasons.get(item)}})})) };
}
export type UsageReport = ReturnType<typeof report>;

function breakdown(rows:Row[]) {
  const selected=(...roles:Row['role'][])=>report(rows.filter(r=>roles.includes(r.role)));
  // Old main rows have no task information. Preserve their original accounting.
  const auxiliary=(r:Row)=>r.role==='main' && !!r.task && r.task!=='chat';
  const dialogue=rows.filter(r=>!auxiliary(r));
  return {...report(rows),interest:selected('interest'),main:report(dialogue.filter(r=>r.role==='main')),
    chat:report(dialogue.filter(r=>r.role==='interest'||r.role==='main')),drawingText:report(rows.filter(auxiliary)),
    task:selected('task'),stt:selected('stt'),vision:selected('vision'),detail:selected('detail'),draw:selected('draw'),memory:selected('memory'),
    outbound:selected('outbound'),personality:selected('personality'),mention:selected('mention'),rag:selected('rag'),web:selected('web'),compact:selected('compact'),mainCompact:selected('mainCompact')};
}

/** Aggregates and individual measured requests are stored separately. */
export class UsageMeter {
  private revision = 0;
  get version() { this.diagnostics.prune(); return this.revision; }
  private readonly writer?: JsonWriter;
  private readonly diagnostics:UsageDiagnostics;
  private readonly requests?:UsageRequests;
  private readonly session: Row[] = [];
  private readonly recent: Sample[] = [];
  private data: z.infer<typeof stored> = { version: 1, day: dayFormat.format(Date.now()), today: [], all: [] };
  private warning = '';
  constructor(file?: string, changed=()=>{},requestFile=file?.replace(/(\.json)?$/i,'.requests.sqlite')) {
    if (requestFile) this.requests=new UsageRequests(requestFile);
    this.diagnostics=new UsageDiagnostics(file && file.replace(/(\.json)?$/i,'.diagnostics.json'),()=>{
      this.revision++;
      changed();
    });
    if (file && existsSync(file)) {
      try {
        this.data = stored.parse(JSON.parse(readFileSync(file, 'utf8')));
      } catch {
        this.warning = '历史统计读取失败，原文件已保留。当前仅统计本次运行。';
        return;
      }
    }
    if (file) this.writer = new JsonWriter(file, () => this.data, failed => {
      this.revision++;
      this.warning = failed ? '统计文件写入失败，正在重试。' : '';
      changed();
    });
  }

  async close() {
    this.diagnostics.stop();
    await this.flush();
    this.requests?.close();
  }
  requestPage(before?:number) {
    return this.requests?.page(before) ?? {items:[],next:undefined};
  }
  requestReport(body:unknown,exporting=false) {
    if (!this.requests) throw Error('Request history unavailable.');
    return this.requests.report(body,exporting);
  }
  consoleReport(body:unknown,exporting=false) {
    if (!this.requests) throw Error('Request history unavailable.');
    return this.requests.consoleReport(body,exporting);
  }
  groupUsage(groupId:string) {
    return this.requests?.group(groupId);
  }
  chatGroupUsage(groupId:string) {
    return this.requests?.chatGroup(groupId);
  }
  async flush() {
    this.requests?.flush();
    await Promise.all([this.writer?.flush(),this.diagnostics.flush()]);
  }

  rollDay() {
    const current = dayFormat.format(Date.now());
    if (this.data.day === current) return false;
    this.revision++;
    this.diagnostics.prune();
    this.data.day = current;
    this.data.today = [];
    this.writer?.changed();
    return true;
  }

  record(event: UsageEvent) {
    this.rollDay();
    this.revision++;
    const { role, task, gateGroup, target: { bridge,provider, model }, durationMs, usage, failed } = event;
    this.diagnostics.record(event);
    const time=Date.now();
    this.requests?.record(event,time);
    const delta = measure(usage, failed);
    const attempt=safeAttempt(event.attempt);
    const failureCode=safeFailureCode(event.failureCode);
    const gateIssue=role==='interest' && failed && event.gateIssue && Object.hasOwn(gateIssues,event.gateIssue)
      ? gateIssues[event.gateIssue] : undefined;
    if ((attempt ?? 1)>1) {
      delta.retries=1;
      delta.retryTokens=delta.totalTokens;
      delta.retryUncached=delta.uncached;
    }
    const prefix=event.historyPrefix;
    if (prefix?.layoutChanged) delta.layoutSwitches=1;
    // A single user item has no complete history blocks to compare.
    if (prefix?.blocks===0) {
      delta.singleCalls=1;
      delta.singleToolChanges=Number(!!prefix.toolsChanged && !prefix.layoutChanged);
      delta.singleUncached=delta.uncached;
      delta.singleRead=delta.cacheRead;
    } else if (prefix && (prefix.matched==null || prefix.layoutChanged)) delta.prefixFirst=1;
    else if (event.historyPrefix?.matched!=null) {
      delta.prefixChecks=1;
      delta.prefixChanges=Number(!!event.historyPrefix.settingsChanged);
      delta.prefixToolChanges=Number(!!event.historyPrefix.toolsChanged);
      delta.prefixHeadChanges=Number(event.historyPrefix.toolPlacement==='head');
      delta.prefixTailChanges=Number(event.historyPrefix.toolPlacement==='tail');
      delta.prefixResets=Number(event.historyPrefix.matched===0);
    }
    for (const rows of [this.session, this.data.today, this.data.all]) {
      let item = rows.find(r => r.role === role && r.task===task && r.bridge===bridge && r.provider === provider && r.model === model && r.gateGroup === gateGroup);
      if (!item) {
        item = { role, ...(bridge && {bridge}),provider, model, ...(task && {task}), ...(gateGroup && {gateGroup}), ...empty() };
        rows.push(item);
      }
      increment(item, delta);
      if (failed) {
        const label=gateIssue ?? failureCode ?? 'MODEL_ERROR';
        const counts=reasons.get(item) ?? {};
        counts[label]=(counts[label] ?? 0)+1;
        reasons.set(item,counts);
      }
    }
    const retryCause=safeFailureCode(event.retryCause);
    const transport=safeTransport(event.transport);
    const retryDelayMs=safeRetryDelay(event.retryDelayMs);
    this.recent.unshift({ turnId:traceId.parse(event.turnId), time, role, task, routing:event.routing, ...(bridge && {bridge}),provider, model, gateGroup, durationMs:duration(durationMs),
      ...(failureCode && {failureCode}),...(gateIssue && {gateIssue}),
      ...(retryCause && {retryCause}),
      ...(transport && {transport}),...(retryDelayMs!==undefined && {retryDelayMs}),...(attempt && {attempt}),
      ...(event.historyPrefix && {historyPrefix:displayPrefix(event.historyPrefix)}),
      ...(event.voiceDeclared !== undefined && {voiceDeclared:event.voiceDeclared}), ...delta });
    if (this.recent.length > 20) this.recent.pop();
    this.writer?.changed();
  }

  snapshot() {
    this.rollDay();
    return {
      day: this.data.day, today: breakdown(this.data.today), all: breakdown(this.data.all),
      session: breakdown(this.session), warning: [this.warning,this.diagnostics.warning,this.requests?.warning].filter(Boolean).join(' '),
      diagnostics:this.diagnostics.snapshot(),
      recent: this.recent.map(item => summary(item)),
    };
  }
}
