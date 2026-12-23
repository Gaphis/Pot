import type { EmbeddedMessage } from '../../harness/contracts.js';
import { normalizeFaces } from './faces.js';

const privateParams = /[?&](?:amp;)?(?:rkey|auth_token|access_token|signature|skey|token|key)=/i;

// QQ can put authenticated CDN links directly into human-readable forwarded text.
// Never keep these links in the UI, original message store, or model input.
export function safeText(input: string) {
  return input.replace(/(?:https?:)?\/\/[^\s<>"']+/gi, url =>
    privateParams.test(url) ? '〔附件地址已移除〕' : url)
    .replace(/\b(?:rkey|auth_token|access_token|skey)=[^\s&<>"']+/gi, '〔凭据已移除〕');
}

function signedImage(line: string) {
  const raw = /\bURL[:：]\s*(https:\/\/\S+)/i.exec(line)?.[1];
  if (!raw || raw.length > 8192 || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.hostname !== 'multimedia.nt.qq.com.cn' || url.pathname !== '/download' ||
      url.port || url.username || url.password || url.hash) return;
  if (!['appid','fileid','rkey'].every(key => url.searchParams.get(key))) return;
  return url.href;
}

type Attach = (path:string, kind:'image'|'image/gif', url?:string) => void;
const root = /^===\s*消息\s*(\d{1,4})\s*===$/;
const child = /^---\s*第\s*(\d{1,4})\s*条\s*---$/;

// Tencent also encodes a tree as an indented transcript in content. Paths belong to
// this envelope only. Speakers, references and @ inside it are never live events.
export function transcript(input:string, attach:Attach, base = '') {
  // Media-only forwards omit [消息内容] entirely. Never pass their sender
  // labels, filenames or signed download lines on as the outer user's words.
  if (!input.includes('===') || (!input.includes('[消息内容]') && !/^\s*\[附件\d*\]/m.test(input))) return;
  const lines = input.trim().split(/\r?\n/);
  const start = lines.findIndex(line => root.test(line.trim()));
  if (start < 0 || start > 2) return;
  const heading = lines.slice(0,start).join('').trim();
  if (heading && !/^\[[^\r\n\]]{0,96}聊天记录\]$/.test(heading)) return;
  const records: EmbeddedMessage[] = [];
  const stack: EmbeddedMessage[] = [];
  let current: EmbeddedMessage|undefined;
  let continuation = false;
  const ids = new Set<string>();
  let clipped = false;
  for (const line of lines.slice(start)) {
    const value = line.trim();
    if (!value) continue;
    const level = Math.floor((line.length - line.trimStart().length) / 4);
    const outer = root.exec(value);
    const nested = child.exec(value);
    if (outer || nested) {
      const depth = outer ? 0 : level + 1;
      const parent = stack[depth-1];
      if (depth > 7 || (depth && !parent)) {
        clipped = true;
        current = undefined;
        continue;
      }
      if (records.length >= 128) { clipped = true; break; }
      const path = [parent?.path ?? base,(outer ?? nested)![1]].filter(Boolean).join('.');
      if (ids.has(path)) { current = undefined; clipped = true; continue; }
      ids.add(path);
      current = { path, kind:'message', text:'' };
      records.push(current);
      stack.length = depth;
      stack.push(current);
      continuation = false;
      continue;
    }
    if (!current) continue;
    if (value.startsWith('[消息内容]')) {
      current.text = safeText(normalizeFaces(value.slice(6).trim(),false));
      continuation = true;
    } else if (value.startsWith('[发送者]')) {
      current.sender = safeText(value.slice(5).trim()).slice(0,96) || undefined;
      continuation = false;
    } else if (value.startsWith('[消息类型]')) {
      if (value.includes('引用')) current.kind = 'quote';
      else if (value.includes('转发')) current.kind = 'forward';
      continuation = false;
    } else if (value === '[关联消息]') {
      continuation = false;
    } else if (/^\[附件\d*\]/.test(value)) {
      const kind = /类型[:：]\s*(图片|动图)/.exec(value)?.[1];
      if (kind) attach(current.path,kind === '动图' ? 'image/gif' : 'image',signedImage(value));
      continuation = false;
    } else if (continuation) current.text += '\n' + safeText(normalizeFaces(value,false));
  }
  if (!records.length) return;
  return { records,clipped };
}
