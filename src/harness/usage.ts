import { existsSync, readFileSync } from 'node:fs';
import { JsonWriter } from './json-writer.js';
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
  prefixChecks:count.default(0),prefixChanges:count.default(0),
});
const dimensions = z.object({
  role: agentRole,
  task:z.enum(['chat','accepted','finished','full']).optional(),
  provider: modelSchema.shape.provider, model: z.string().max(200),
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
type Sample = Row & FailureSample & { time: number; durationMs: number; routing?:UsageEvent['routing']; historyPrefix?:UsageEvent['historyPrefix']; voiceDeclared?:boolean };

function empty(): Counts {
  return { calls: 0, failed: 0, missing: 0, retries:0, uncached: 0, cacheRead: 0, cacheWrite: 0,
    unclassified: 0, output: 0, totalTokens: 0, retryTokens:0, retryUncached:0, prefixChecks:0, prefixChanges:0 };
}

function increment(dest: Counts, delta: Counts) {
  for (const key of Object.keys(counters.shape) as (keyof Counts)[]) dest[key] += delta[key];
}

function measure(usage: TokenUsage | undefined, failed: boolean): Counts {
  const result = { ...empty(), calls: 1, failed: Number(failed) };
  if (!usage) return { ...result, missing: 1 };
  const { input, output, cacheRead = 0, cacheWrite = 0 } = usage;
  const split = usage.cacheReported ?? (usage.cacheRead !== undefined);
  result.uncached = split ? input : 0;
  result.unclassified = split ? 0 : input;
  result.cacheRead = cacheRead;
  result.cacheWrite = cacheWrite;
  result.output = output;
  result.totalTokens = usage.totalTokens || input + output + cacheRead + cacheWrite;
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
    vision:selected('vision'),detail:selected('detail'),draw:selected('draw'),memory:selected('memory'),
    outbound:selected('outbound'),personality:selected('personality'),mention:selected('mention'),rag:selected('rag'),web:selected('web'),compact:selected('compact'),mainCompact:selected('mainCompact')};
}

/** Counts only provider-reported usage. The file contains aggregates, never past messages. */
export class UsageMeter {
  private revision = 0;
  get version() { return this.revision; }
  private readonly writer?: JsonWriter;
  private readonly session: Row[] = [];
  private readonly recent: Sample[] = [];
  private data: z.infer<typeof stored> = { version: 1, day: dayFormat.format(Date.now()), today: [], all: [] };
  private warning = '';
  constructor(file?: string, changed=()=>{}) {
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

  flush() { return this.writer?.flush(); }

  rollDay() {
    const current = dayFormat.format(Date.now());
    if (this.data.day === current) return false;
    this.revision++;
    this.data.day = current;
    this.data.today = [];
    this.writer?.changed();
    return true;
  }

  record(event: UsageEvent) {
    this.rollDay();
    this.revision++;
    const { role, task, gateGroup, target: { provider, model }, durationMs, usage, failed } = event;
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
    if (event.historyPrefix?.matched!=null) {
      delta.prefixChecks=1;
      delta.prefixChanges=Number(!!event.historyPrefix.settingsChanged);
    }
    for (const rows of [this.session, this.data.today, this.data.all]) {
      let item = rows.find(r => r.role === role && r.task===task && r.provider === provider && r.model === model && r.gateGroup === gateGroup);
      if (!item) {
        item = { role, provider, model, ...(task && {task}), ...(gateGroup && {gateGroup}), ...empty() };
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
    this.recent.unshift({ time: Date.now(), role, task, routing:event.routing, provider, model, gateGroup, durationMs,
      ...(failureCode && {failureCode}),...(gateIssue && {gateIssue}),
      ...(retryCause && {retryCause}),
      ...(transport && {transport}),...(retryDelayMs!==undefined && {retryDelayMs}),...(attempt && {attempt}),
      ...(event.historyPrefix && {historyPrefix:event.historyPrefix}),
      ...(event.voiceDeclared !== undefined && {voiceDeclared:event.voiceDeclared}), ...delta });
    if (this.recent.length > 20) this.recent.pop();
    this.writer?.changed();
  }

  snapshot() {
    this.rollDay();
    return {
      day: this.data.day, today: breakdown(this.data.today), all: breakdown(this.data.all),
      session: breakdown(this.session), warning: this.warning,
      recent: this.recent.map(item => summary(item)),
    };
  }
}
