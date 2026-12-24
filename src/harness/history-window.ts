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
  const messages: string[] = [];
  let linked = 0;
  for (let i=0; i<rows.length; ++i) {
    const row = rows[i]!;
    if (i < cut) {
      if (!pins.has(row.id)) continue;
      ++linked;
    }
    messages.push(i < past ? historical(row, rowLimit) : row.json);
  }
  // Summarize the same retired range regardless of which earlier rows
  // this request also needs in full. A one-off quote cannot shift the sample.
  const excerpts = cut ? windowExcerpts(rows.slice(0,cut), Math.min(2048, Math.floor(budget/10))) : '';
  return { messages, omitted: cut - linked, linked, excerpts };
}
