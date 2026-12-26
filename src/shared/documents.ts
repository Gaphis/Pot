import { z } from 'zod';
import { containsCredentials } from './sensitive-text.js';

export const inputBytes=4*1024*1024;
export const outputBytes=32*1024;
export const outputFormats=z.enum(['txt','md','csv','json']);
export type InputFormat=z.infer<typeof outputFormats> | 'pdf' | 'docx';
export type DocumentSource={id:string;format:InputFormat;size?:number;url:string};
export type DocumentOption={
  id:string;format:InputFormat;size?:number;generated:boolean;title?:string;source?:number;attachment?:number;
};
export type DocumentSegment={type:'document';name:string;data:Buffer};

const mime=new Map<string,InputFormat>([
  ['text/plain','txt'],['text/markdown','md'],['text/csv','csv'],['application/json','json'],
  ['application/pdf','pdf'],['application/vnd.openxmlformats-officedocument.wordprocessingml.document','docx'],
]);

// A platform filename is an extension hint only. Never preserve paths,
// filenames or URL tokens in the chat timeline.
export function inputFormat(name:unknown,kind:string) {
  const ext=typeof name==='string' && /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  const type=mime.get(kind);
  if (!ext) return type;
  if (ext!=='txt' && ext!=='md' && ext!=='csv' && ext!=='json' && ext!=='pdf' && ext!=='docx') return;
  if (type && type!==ext && !(type==='txt' && outputFormats.safeParse(ext).success)) return;
  return ext;
}

export const documentTitle=z.string().min(1).max(48).regex(/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u)
  .refine(s=>!containsCredentials(s) && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(s.trim()));

export function attachmentName(...names:unknown[]) {
  return names.find((name):name is string=>typeof name==='string' && !!name.trim())?.trim();
}

export function attachmentSize(...sizes:unknown[]) {
  for (const value of sizes) {
    const size=typeof value==='string' && /^\d+$/u.test(value.trim()) ? Number(value) : value;
    if (typeof size==='number' && Number.isSafeInteger(size) && size>=0) return size;
  }
}

// Parse cell boundaries before checking the whole value, including quoted
// fields and doubled quotes. Reject ambiguous or unterminated quoting.
function safeCsv(text:string) {
  let cell='',quoted=false,closed=false;
  for (let i=0;i<=text.length;i++) {
    const c=text[i];
    if (quoted) {
      if (c==='"' && text[i+1]==='"') {cell+='"';i++;}
      else if (c==='"') {quoted=false;closed=true;}
      else if (c===undefined) return false;
      else cell+=c;
    } else if (c===undefined || /[,;\t\r\n]/u.test(c)) {
      const value=cell.trim().replace(/^['"\s]+/u,'');
      if (/^[=+@＝＋＠]/u.test(value) || (/^[-－]/u.test(value) && !/^-(?:\d+(?:\.\d+)?)?$/u.test(value))) return false;
      cell='';closed=false;
    } else if (c==='"' && !closed && !cell.trim()) quoted=true;
    else if (c==='"' || (closed && c.trim())) return false;
    else cell+=c;
  }
  return true;
}

export function validDocument(file:DocumentSegment) {
  const dot=file.name.lastIndexOf('.');
  const format=file.name.slice(dot+1);
  if (dot<1 || !documentTitle.safeParse(file.name.slice(0,dot)).success || !outputFormats.safeParse(format).success ||
      !file.data.length || file.data.length>outputBytes) return false;
  const text=file.data.toString('utf8');
  if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/u.test(text) ||
      !Buffer.from(text).equals(file.data) || containsCredentials(text)) return false;
  if (format==='json') {
    try { JSON.parse(text); } catch { return false; }
  }
  // Spreadsheet programs can evaluate cells beginning with a formula.
  if (format==='csv' && !safeCsv(text)) return false;
  return true;
}
