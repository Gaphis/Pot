import { z } from 'zod';

export const webQuery = z.string().trim().min(1).max(180)
  .refine(q=>!/[\p{Cc}\p{Cf}]|@|:\/\/|\bsk-[\w-]{8,}|(?:token|secret|api[_-]?key|rkey)\s*[:=]|\d{8,}|[a-f0-9]{24,}/iu.test(q));
// Validate both the initial URL and every redirect. DNS checks happen on
// the connection itself, after this syntactic check.
export const publicPage = z.string().max(2048).refine(raw=>{
  if (!/^https?:\/\//i.test(raw) || /[\s\\\p{Cc}\p{Cf}]/u.test(raw) || !URL.canParse(raw)) return false;
  const u = new URL(raw);
  // URL normalizes the scheme's default port to ''. Only allow the two
  // common alternate web ports, with matching protocols.
  if (u.port && u.port !== (u.protocol==='https:' ? '8443' : '8080')) return false;
  if (u.username || u.password || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) ||
      /(?:^|\.)(?:local|localhost|internal|lan|home|arpa|onion|invalid|test)$/i.test(u.hostname)) return false;
  if (/(?:^|\.)(?:qpic\.cn|qlogo\.cn|multimedia\.nt\.qq\.com\.cn)$/i.test(u.hostname)) return false;
  try {
    // Exempt a small set of literal documentation filters, never an
    // arbitrary short authorization code. Check every other value as before.
    const inspected=decodeURIComponent(raw).replace(
      /([?&])(?:code=(?:[1-5]\d{2}|(?:ERR|HTTP)_[A-Z0-9_]{1,48})|auth=(?:oauth2?|basic|none))(?=[&#]|$)/g,'$1');
    return !/(?:token|api.?key|secret|password|auth|signature|rkey|skey|session|access.?key|cookie|ticket|[?&](?:key|sig|code))=|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}|[\p{Cc}\p{Cf}]/iu.test(inspected);
  } catch { return false; }
}).transform(raw=>{const u=new URL(raw);u.hash='';return u.href;}).pipe(z.string().max(2048));
export const webLinks = z.array(z.object({title:z.string().min(1).max(180),url:publicPage})).max(6);
export type WebLink = z.infer<typeof webLinks>[number];
const webFormat = z.enum(['markdown','text','html']);
const hosts=z.array(z.string().max(253).regex(/^[a-z0-9.-]+$/)).min(1).max(10);
export const webFetchTask = z.strictObject({
  allowedHosts:hosts.optional(),
  stopAtHosts:hosts.optional(),
  url: publicPage, format: webFormat.optional(), timeout: z.int().min(1).max(60).optional(),
});
export type WebFetchTask = z.infer<typeof webFetchTask>;
export const webResult = z.object({
  title:z.string().min(1).max(180),
  url:z.string().max(2048).refine(s=>{
    if (!URL.canParse(s)) return false;
    const u=new URL(s);
    return ['https:','http:'].includes(u.protocol) && !u.username && !u.password &&
      u.hostname.includes('.') && !/^[\d.]+$|\.local$|\.localhost$/i.test(u.hostname);
  }),
  date:z.string().max(32).optional(), summary:z.string().min(1).max(600),
});
export const webResults = z.array(webResult).max(6);
export type WebResult = z.infer<typeof webResult>;
export const webFetchResult = z.strictObject({
  url:publicPage, format:webFormat, title:z.string().max(180), contentType:z.string().max(120),
  content:z.string().max(48000), truncated:z.boolean(), resolvedOnly:z.literal(true).optional(),
}).refine(result=>result.resolvedOnly ? !result.content : !!result.content);
export type WebFetchResult = z.infer<typeof webFetchResult>;

export type PageFetch = (url:string, signal:AbortSignal,
  options?:Pick<WebFetchTask,'format'|'allowedHosts'|'stopAtHosts'>)=>Promise<WebFetchResult>;
