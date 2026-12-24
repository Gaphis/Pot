import type { Message } from './contracts.js';
import { boundedText, windowExcerpts } from './gate-summary.js';

interface HistoryRow {
  seq: number;
  id: string;
  json: string;
  bytes: number;
}

export interface HistoryWindow {
  kib: number;
  keep: number;
  pins?: string[];
}

// Keep album order, quote paths and speaker attribution. Split the space
// left after metadata between the outer text, captions and forwarded text.
function linkedRow(row: HistoryRow, limit: number) {
  if (row.bytes <= limit) return row.json;
  const m = JSON.parse(row.json) as Message;
  m.clipped = true;
  const fields: { text: string; set: (value: string) => void }[] = [];
  function reserve(text: string | undefined, set: (value: string) => void) {
    if (!text) return;
    fields.push({ text, set });
    set('');
  }
  reserve(m.text, value => m.text = value);
  for (const a of m.attachments ?? []) reserve(a.description, value => a.description = value);
  for (const e of m.embedded ?? []) reserve(e.text, value => e.text = value);
  // If the paths alone exceed a soft window, retain a short excerpt
  // per field instead of passing an album or transcript of empty strings.
  let remaining = Math.max(48 * fields.length, limit - Buffer.byteLength(JSON.stringify(m)) - 1);
  // Small fields give their unused share back to the larger ones.
  fields.sort((a,b) => a.text.length - b.text.length);
  for (const [i,field] of fields.entries()) {
    const value = boundedText(field.text, Math.floor(remaining / (fields.length - i)));
    field.set(value);
    remaining -= Buffer.byteLength(JSON.stringify(value)) - 2;
  }
  const json = JSON.stringify(m);
  return Buffer.byteLength(json) < row.bytes ? json : row.json;
}

// A past transcript can dwarf all neighboring turns. Only trim its copy
// for this request. Never change the live row or the original user trigger.
function historical(row: HistoryRow, budget: number) {
  if (row.bytes <= budget) return row.json;
  const m = JSON.parse(row.json) as Message;
  const image = m.attachments?.find(a => a.description && !a.path && !a.quoted);
  const json = JSON.stringify({
    id: m.id, userId: m.userId, timestamp: m.timestamp, isSelf: m.isSelf,
    replyToId: m.replyToId, unresolvedQuote: m.unresolvedQuote, clipped: true,
    attachments: image && [{kind:image.kind, description:boundedText(image.description!, Math.floor(budget/4))}],
    text: boundedText(m.text, Math.floor(budget/2)),
  });
  return Buffer.byteLength(json) < row.bytes ? json : row.json;
}

export function historyWindow(
  rows: readonly HistoryRow[], start: number, window: HistoryWindow, references: string[],
) {
  const budget = window.kib * 1024;
  const past = start - rows[0]!.seq;
  if (!budget || past <= 0 || past >= rows.length) return;
  const rowLimit = Math.min(4096, Math.max(768, Math.floor(budget/12)));
  let size = 0, oversized = false;
  for (let i=0; i<past; ++i) {
    const bytes = rows[i]!.bytes;
    size += Math.min(rowLimit, bytes);
    oversized ||= bytes > rowLimit;
  }
  if (size <= budget && !oversized) return;

  // Drop whole blocks from a fixed origin. Adjacent requests share the
  // exact same prefix until the next boundary, even across a restart.
  const lastCut = Math.max(0, past - window.keep);
  let cut = 0;
  while (size > budget && cut < lastCut) {
    let block = 0;
    while (block < budget/2 && cut < lastCut) block += Math.min(rowLimit, rows[cut++]!.bytes);
    size -= block;
  }
  const pins = new Set([...references, ...(window.pins ?? [])]);
  // The window is soft, but many mention candidates should not each
  // consume a whole window. Reserve the largest share for direct quotes.
  const explicit = new Set(references);
  const limits = new Map<HistoryRow, number>();
  const targets = rows.slice(0,past).filter(row => pins.has(row.id));
  targets.sort((a,b) => Number(explicit.has(b.id)) - Number(explicit.has(a.id)) || a.bytes - b.bytes);
  let remaining = budget;
  const quotes = targets.filter(row => explicit.has(row.id)).length;
  for (const [index,row] of targets.entries()) {
    const share = Math.floor(remaining / (targets.length-index));
    const priority = index < quotes ? Math.floor(budget / Math.max(2,quotes)) : 0;
    const limit = Math.max(rowLimit, share, priority);
    limits.set(row, limit);
    remaining -= Math.min(limit,row.bytes);
  }
  const messages: string[] = [];
  let linked = 0;
  for (let i=0; i<rows.length; ++i) {
    const row = rows[i]!;
    if (i < cut) {
      if (!pins.has(row.id)) continue;
      ++linked;
    }
    const limit = limits.get(row);
    messages.push(limit ? linkedRow(row, limit) : i < past ? historical(row, rowLimit) : row.json);
  }
  // Summarize the same retired range regardless of which earlier rows
  // this request also needs in full. A one-off quote cannot shift the sample.
  const excerpts = cut ? windowExcerpts(rows.slice(0,cut), Math.min(2048, Math.floor(budget/10))) : '';
  return { messages, omitted: cut - linked, linked, excerpts };
}
