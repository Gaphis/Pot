import type { Message } from './contracts.js';

export interface GateSummary {
  covered: number;
  text: string;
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

function excerpt(json: string) {
  const message = JSON.parse(json) as Message;
  // Only the outer speaker's words are eligible. Never flatten quoted records or
  // repeat OCR, signed image links or forwarded names as statements by this user.
  const image = message.isSelf && message.attachments?.find(a => a.description)?.description;
  const text = [message.text, image].filter(Boolean).join(' ').replace(/\s+/g,' ').trim();
  if (!text || /^〔(?:附件|图片|表情包|聊天记录|合并转发|引用消息)〕$/.test(text)) return '';
  return (message.isSelf ? '机器人' : message.userId ?? '') + ' ' + boundedText(text, 240);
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

export function digestHistory(previous: GateSummary | undefined, rows: readonly {json:string}[], bytes: number) {
  const lines = rows.map(row => excerpt(row.json)).filter(Boolean);
  const carry = previous?.text ?? '';
  const retained = boundedText(carry,lines.length ? Math.floor(bytes/3) : bytes);
  const space = bytes - Buffer.byteLength(JSON.stringify(retained)) - 4;
  const notes = [retained,sample(lines,space)].filter(Boolean).join('\n');
  const summary = {
    covered:(previous?.covered ?? 0) + rows.length,
    text:boundedText(notes || '更早的消息没有可用正文。',bytes),
  };
  const source = lines.length ? JSON.stringify({
    previous:carry, count:rows.length, excerpts:sample(lines,12000),
  }) : '';
  return {summary,source};
}
