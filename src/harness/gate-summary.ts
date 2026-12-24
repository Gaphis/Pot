import type { Message } from './contracts.js';

export interface GateSummary {
  covered: number;
  text: string;
  // A text-only fallback stays local. Model-written summaries can mix media
  // with conversation, so replacing the mixed summary is safer than redacting it.
  media?: { until: number; fallback: string };
}

export interface Compaction {
  source: string;
  refine(text: string): string;
}

// Cap JSON-encoded text at a complete Unicode boundary, including escaping overhead.
export function boundedText(text: string, bytes: number) {
  let length = 0;
  let end = 0;
  for (const c of text) {
    length += Buffer.byteLength(JSON.stringify(c)) - 2;
    if (length > bytes) break;
    end += c.length;
  }
  return text.slice(0, end);
}

function excerpt(json: string, omitExternal = false) {
  const message = JSON.parse(json) as Message;
  // Never present OCR or a forward as the speaker's own words. Keep visual
  // evidence separate and omit URLs, quoted media and credential-like data.
  const text = message.text.replace(/\s+/g,' ').trim();
  const description = omitExternal && !message.isSelf ? undefined : message.attachments?.find(a => !a.quoted && !a.path && a.description &&
    (a.kind === 'image' || a.kind.startsWith('image/')))?.description;
  const image = description && !/https?:|data:|rkey=|token=|\/draw\s+auth\b/i.test(description)
    ? boundedText(description.replace(/\s+/g, ' ').trim(), 120) : '';
  const words = /^〔(?:附件|图片|表情包|聊天记录|合并转发|引用消息)〕$/.test(text) ? '' : text;
  if (!words && !image) return '';
  const speaker = message.isSelf ? '机器人' : message.userId ?? '';
  return [speaker, boundedText(words, image ? 100 : 240), image && '〔图像摘要〕' + image].filter(Boolean).join(' ');
}

// Pick representative excerpts across the entire retired range. Cap the amount sent
// to the compactor independently of the (much larger) gate context.
function sample(lines: string[], budget: number) {
  if (!lines.length) return '';
  const total = lines.reduce((n,line) => n + Buffer.byteLength(line) + 1, 0);
  if (total <= budget) return lines.join('\n');
  const count = Math.min(lines.length, Math.max(1, Math.floor(budget/120)));
  const share = Math.max(1, Math.floor(budget/count)-1);
  const output: string[] = [];
  for (let i=0;i<count;i++) {
    const index = count === 1 ? lines.length-1 : Math.round(i*(lines.length-1)/(count-1));
    output.push(boundedText(lines[index]!,share));
  }
  return output.join('\n');
}

function digest(carry: string, lines: string[], bytes: number) {
  const retained = boundedText(carry,lines.length ? Math.floor(bytes/3) : bytes);
  const space = bytes - Buffer.byteLength(JSON.stringify(retained)) - 4;
  const notes = [retained,sample(lines,space)].filter(Boolean).join('\n');
  return boundedText(notes || '更早的消息没有可用正文。',bytes);
}

export function digestHistory(previous: GateSummary | undefined, rows: readonly {json:string; expires?:number}[], bytes: number) {
  const lines = rows.map(row => excerpt(row.json)).filter(Boolean);
  const carry = previous?.text ?? '';
  const summary: GateSummary = {
    covered:(previous?.covered ?? 0) + rows.length,
    text:digest(carry,lines,bytes),
  };
  const until = rows.reduce((at,row) => row.expires && row.json.includes('"description"')
    ? Math.min(at,row.expires) : at, previous?.media?.until ?? Infinity);
  if (Number.isFinite(until)) {
    const textOnly = rows.map(row => excerpt(row.json, true)).filter(Boolean);
    summary.media = { until, fallback: digest(previous?.media?.fallback ?? carry,textOnly,bytes) };
  }
  const source = lines.length ? JSON.stringify({
    previous:carry, count:rows.length, excerpts:sample(lines,12000),
  }) : '';
  return {summary,source};
}

// A request window is a temporary view. Sample only a few older rows, so
// preparing it never parses the entire retained timeline or calls a model.
export function windowExcerpts(rows: readonly {json: string}[], bytes: number) {
  const count = Math.min(rows.length, Math.max(1, Math.floor(bytes / 160)));
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const at = count === 1 ? rows.length - 1 : Math.round(i * (rows.length - 1) / (count - 1));
    const line = excerpt(rows[at]!.json);
    if (line) lines.push(line);
  }
  return boundedText(sample(lines,bytes), bytes);
}
