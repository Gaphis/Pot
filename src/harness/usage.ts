import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { agentRole,modelSchema, type TokenUsage } from '../bridge/protocol.js';
import type { UsageEvent } from './models.js';

const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const count = z.int().nonnegative();
const counters = z.object({
  calls: count, failed: count, missing: count, retries:count.default(0),
  uncached: count, cacheRead: count, cacheWrite: count, unclassified: count,
  output: count, totalTokens: count,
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
type Sample = Row & { time: number; durationMs: number; routing?:UsageEvent['routing'] };

function empty(): Counts {
  return { calls: 0, failed: 0, missing: 0, retries:0, uncached: 0, cacheRead: 0, cacheWrite: 0,
    unclassified: 0, output: 0, totalTokens: 0 };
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

function report(rows: Row[]) {
  const total = empty();
  for (const item of rows) increment(total, item);
  return { ...summary(total), rows: rows.map(item => summary(item)) };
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
    rag:selected('rag'),compact:selected('compact'),mainCompact:selected('mainCompact')};
}

/** Counts only provider-reported usage. The file contains aggregates, never past messages. */
export class UsageMeter {
  private readonly file?: string;
  private readonly session: Row[] = [];
  private readonly recent: Sample[] = [];
  private data: z.infer<typeof stored> = { version: 1, day: dayFormat.format(Date.now()), today: [], all: [] };
  private warning = '';
  private readOnly = false;
  
  constructor(file?: string) {
    this.file = file;
    if (file && existsSync(file)) {
      try {
        this.data = stored.parse(JSON.parse(readFileSync(file, 'utf8')));
      } catch {
        this.readOnly = true;
        this.warning = '历史统计读取失败，原文件已保留。当前仅统计本次运行。';
      }
    }
  }

  rollDay() {
    const current = dayFormat.format(Date.now());
    if (this.data.day === current) return false;
    this.data.day = current;
    this.data.today = [];
    return true;
  }

  record(event: UsageEvent) {
    this.rollDay();
    const { role, task, gateGroup, target: { provider, model }, durationMs, usage, failed } = event;
    const delta = measure(usage, failed);
    delta.retries=Number((event.attempt ?? 1)>1);
    for (const rows of [this.session, this.data.today, this.data.all]) {
      let item = rows.find(r => r.role === role && r.task===task && r.provider === provider && r.model === model && r.gateGroup === gateGroup);
      if (!item) {
        item = { role, provider, model, ...(task && {task}), ...(gateGroup && {gateGroup}), ...empty() };
        rows.push(item);
      }
      increment(item, delta);
    }
    this.recent.unshift({ time: Date.now(), role, task, routing:event.routing, provider, model, gateGroup, durationMs, ...delta });
    if (this.recent.length > 20) this.recent.pop();
    if (this.file && !this.readOnly) {
      try {
        writeFileSync(this.file + '.tmp', JSON.stringify(this.data) + '\n', { mode: 0o600 });
        renameSync(this.file + '.tmp', this.file);
        this.warning = '';
      } catch {
        // Accounting failures must not cause duplicate model calls or drop a chat reply.
        this.warning = '统计文件写入失败，当前用量暂存于内存。';
      }
    }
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
