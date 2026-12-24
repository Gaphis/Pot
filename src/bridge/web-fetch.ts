import { lookup } from 'node:dns/promises';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import ipaddr from 'ipaddr.js';
import Turndown from 'turndown';
import { BridgeError, publicPage, webFetchResult, webFetchTask, type WebFetchTask } from './protocol.js';

const { createDocument } = createRequire(import.meta.url)('@mixmark-io/domino') as {
  createDocument(html: string): Document;
};
const maxBytes = 2 * 1024 * 1024;
const maxChars = 48000;
const blocked = () => new BridgeError('WEBFETCH_BLOCKED', 'Only public web pages are accessible.');

export function publicAddress(address: string) {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.parse(address);
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || (ip.toByteArray()[0]! & 0xe0) === 0x20);
}

// Resolve as part of socket creation and use the checked address directly.
// A fresh agent prevents connection reuse, proxy inheritance and a second DNS lookup.
function getPage(url: URL, signal: AbortSignal) {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise<IncomingMessage>((resolve,reject) => {
    const req = client.get(url, {
      signal, agent:false, maxHeaderSize:32768,
      headers: { Accept:'text/html, text/plain, text/markdown, application/json, application/xml',
        'User-Agent':'Pot-WebFetch/1.0', 'Accept-Encoding':'identity' },
      lookup(host, options, done) {
        void lookup(host,{all:true}).then(records=>{
          if (!records.length || records.some(r=>!publicAddress(r.address))) {
            done(blocked(),''); return;
          }
          if (options.all) return done(null,records);
          const record = records.find(r=>r.family===4) ?? records[0]!;
          done(null,record.address,record.family);
        },error=>done(error,''));
      },
    },resolve);
    req.on('error',reject);
  });
}

function render(source:string, url:URL, type:string, format:NonNullable<WebFetchTask['format']>) {
  let title = url.hostname;
  let content = source;
  if (type==='text/html' || type==='application/xhtml+xml') {
    // Parse markup without a browsing context. No scripts or external assets are loaded.
    const doc = createDocument(source);
    title = doc.title?.replace(/\s+/g,' ').trim().slice(0,180) || title;
    if (format!=='html') {
      for (const node of Array.from(doc.querySelectorAll('script,style,noscript,template,iframe,svg,form,object,embed,[hidden],nav'))) {
        node.parentNode?.removeChild(node);
      }
      const main = doc.querySelector('main') ?? doc.querySelector('article');
      const body = main?.textContent?.trim() ? main : doc.body;
      if (format==='markdown') {
        for (const link of Array.from(body.querySelectorAll('a[href],img[src]'))) {
          const attribute = link.tagName==='A' ? 'href' : 'src';
          try {
            const target = new URL(link.getAttribute(attribute)!,url);
            const clean = publicPage.safeParse(target.href);
            if (clean.success) link.setAttribute(attribute,clean.data);
            else link.removeAttribute(attribute);
          } catch { link.removeAttribute(attribute); }
        }
        content = new Turndown({headingStyle:'atx',codeBlockStyle:'fenced'}).turndown(body);
      } else {
        for (const node of Array.from(body.querySelectorAll('p,br,li,div,h1,h2,h3,h4,h5,h6,tr,section,article'))) {
          node.appendChild(doc.createTextNode('\n'));
        }
        content = (body.textContent ?? '').split(/\r?\n/).map(s=>s.trim().replace(/[ \t]+/g,' ')).filter(Boolean).join('\n');
      }
    }
  }
  content = content.trim();
  if (!content) throw new BridgeError('WEBFETCH_EMPTY','No readable content.');
  return webFetchResult.parse({url:url.href,title,format,contentType:type,
    content:content.slice(0,maxChars).replace(/[\uD800-\uDBFF]$/u,''),truncated:content.length>maxChars});
}

export async function webFetch(input: WebFetchTask, signal: AbortSignal, get = getPage) {
  signal.throwIfAborted();
  const parsed = webFetchTask.safeParse(input);
  if (!parsed.success) throw blocked();
  const { format='markdown',timeout=15 } = parsed.data;
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(timeout*1000)]);
  let url = new URL(parsed.data.url);
  try {
    for (let hops=0; hops<=4; hops++) {
      deadline.throwIfAborted();
      const res = await get(url,deadline);
      try {
        const status = res.statusCode ?? 0;
        if ([301,302,303,307,308].includes(status) && res.headers.location) {
          const next = publicPage.safeParse(new URL(res.headers.location,url).href);
          if (!next.success || (url.protocol==='https:' && !next.data.startsWith('https:'))) throw blocked();
          url=new URL(next.data);
          continue;
        }
        if (status<200 || status>=300) throw new BridgeError('WEBFETCH_HTTP_'+status,'Page request failed.');
        const header = res.headers['content-type'] ?? '';
        const type = header.split(';')[0]!.trim().toLowerCase();
        if (!/^(?:text\/(?:html|plain|markdown|xml|csv)|application\/(?:json|xml|xhtml\+xml|rss\+xml|atom\+xml))$/.test(type) ||
            (res.headers['content-encoding'] ?? 'identity')!=='identity') {
          throw new BridgeError('WEBFETCH_TYPE','Unsupported document type or encoding.');
        }
        const chunks:Buffer[]=[];
        let length=0;
        if (Number(res.headers['content-length'])>maxBytes) throw new BridgeError('WEBFETCH_SIZE','Page too large.');
        for await (const chunk of res) {
          deadline.throwIfAborted();
          length+=chunk.length;
          if (length>maxBytes) throw new BridgeError('WEBFETCH_SIZE','Page too large.');
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks,length);
        const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(header)?.[1] ??
          /<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i.exec(bytes.toString('latin1',0,2048))?.[1] ?? 'utf-8';
        deadline.throwIfAborted();
        return render(new TextDecoder(charset).decode(bytes),url,type,format);
      } finally { res.destroy(); }
    }
    throw new BridgeError('WEBFETCH_REDIRECT','Too many redirects.');
  } catch(error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new BridgeError('TIMEOUT','WebFetch deadline exceeded.');
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('WEBFETCH_FAILED','Could not retrieve the web page.');
  }
}
