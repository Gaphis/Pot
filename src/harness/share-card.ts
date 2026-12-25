import { createRequire } from 'node:module';
import { z } from 'zod';
import { BridgeError, publicPage, type WebFetchResult } from '../bridge/protocol.js';
import { pagesIn } from './chat/page-targets.js';
import type { Message } from './contracts.js';
import type { ResearchTools } from './web.js';

const requireHtml=createRequire(import.meta.url);
function createDocument(html:string):Document {
  return requireHtml('@mixmark-io/domino').createDocument(html);
}
const biliHosts=['www.bilibili.com','m.bilibili.com','bilibili.com'];
const xHosts=['x.com','www.x.com','twitter.com','www.twitter.com','mobile.twitter.com'];
const allowedBili=['b23.tv',...biliHosts];
const video=z.object({
  code:z.literal(0),
  data:z.object({
    title:z.string(),desc:z.string().optional(),owner:z.object({name:z.string()}).optional(),
    bvid:z.string().optional(),aid:z.number().optional(),duration:z.number().optional(),
  }),
});
const post=z.object({html:z.string(),author_name:z.string().optional(),url:z.string().optional()});

export function shareTarget(raw:string) {
  const href=publicPage.safeParse(raw).data;
  if (!href) return;
  const u=new URL(href);
  if (u.port) return;
  const {hostname,pathname:path}=u;
  if (hostname==='b23.tv' && /^\/[\w-]{1,80}\/?$/.test(path))
    return {kind:'short' as const,url:'https://b23.tv'+path};
  const rawId=/^\/video\/(BV[A-Za-z0-9]{10}|av\d{1,18})\/?$/i.exec(path)?.[1];
  const id=rawId?.replace(/^bv/i,'BV').replace(/^av/i,'av');
  if (id && biliHosts.includes(hostname))
    return {kind:'video' as const,id,url:'https://www.bilibili.com/video/'+id};
  const status=/^\/([\w]{1,32}|i\/web)\/status\/(\d{1,23})(?:\/(?:photo|video)\/\d+)?\/?$/i.exec(path);
  if (status && xHosts.includes(hostname))
    return {kind:'post' as const,id:status[2]!,url:'https://x.com/'+status[1]+'/status/'+status[2]};
}

export function shareLinks(triggers:readonly Message[]) {
  return [...new Set(triggers.filter(m=>!m.isSelf && !m.clipped)
    .flatMap(m=>pagesIn(m.text)).filter(url=>!!shareTarget(url)))].slice(0,6);
}

function clean(value:string|undefined, length:number) {
  return value?.replace(/https?:\/\/\S+/gi,'').replace(/[\p{Cc}\p{Cf}\s]+/gu,' ')
    .trim().slice(0,length) || undefined;
}
type Card = {site:'B站'|'X';url:string;title?:string;author?:string;description?:string;durationSeconds?:number};
function meta(page:WebFetchResult,site:Card['site'],url:string):Card|undefined {
  if (!/html/i.test(page.contentType)) return;
  // Read only head metadata. Never run scripts, load embeds or forward raw HTML.
  const doc=createDocument(page.content);
  const read=(key:string)=>doc.querySelector('meta[property="'+key+'"],meta[name="'+key+'"]')?.getAttribute('content') ?? '';
  const title=clean(read('og:title') || read('twitter:title'),180);
  const author=clean(read('author') || read('twitter:creator'),96);
  const description=clean(read('og:description') || read('twitter:description') || read('description'),480);
  if (title || description) return {site,url,title,author,description};
}

export async function parseShareCard(raw:string, fetch:ResearchTools['fetch'], signal:AbortSignal) {
  const target=shareTarget(raw);
  const blocked=()=>new BridgeError('WEBFETCH_BLOCKED','Unsupported card destination.');
  if (!target) throw blocked();
  const get=async (url:string,allowedHosts:string[],stopAtHosts?:string[])=>{
    signal.throwIfAborted();
    const page=await fetch(url,signal,{format:'html',allowedHosts,stopAtHosts});
    signal.throwIfAborted();
    const end=new URL(page.url);
    if (end.protocol!=='https:' || end.port || !allowedHosts.includes(end.hostname)) throw blocked();
    return page;
  };
  const optional=async <T>(read:()=>Promise<T>)=>{
    try { return await read(); }
    catch(error) {
      signal.throwIfAborted();
      if (error instanceof BridgeError && ['WEBFETCH_BLOCKED','QQ_DENIED','CANCELLED','TOOL_POLICY_CHANGED'].includes(error.code))
        throw error;
      return undefined;
    }
  };
  if (target.kind==='post') {
    const card=await optional(async():Promise<Card|undefined>=>{
      const url=new URL('https://publish.x.com/oembed');
      url.searchParams.set('url',target.url);
      url.searchParams.set('omit_script','1');
      url.searchParams.set('dnt','1');
      const result=await get(url.href,['publish.x.com']);
      const data=post.parse(JSON.parse(result.content));
      const source=data.url ? shareTarget(data.url) : target;
      if (source?.kind!=='post' || source.id!==target.id) return;
      const doc=createDocument(data.html);
      const description=clean(doc.querySelector('blockquote p')?.textContent ?? '',480);
      if (description) return {site:'X',url:target.url,author:clean(data.author_name,96),description};
    });
    if (card) return card;
    const page=await get(target.url,xHosts);
    const resolved=shareTarget(page.url);
    if (resolved?.kind==='post' && resolved.id===target.id) return meta(page,'X',target.url);
    return;
  }
  const landing=target.kind==='short' ? await get(target.url,allowedBili,biliHosts) : undefined;
  const resolved=landing ? shareTarget(landing.url) : target;
  if (resolved?.kind!=='video') return;
  const {id,url}=resolved;
  const byId=id.toLowerCase().startsWith('av');
  const card=await optional(async():Promise<Card|undefined>=>{
    const api='https://api.bilibili.com/x/web-interface/view?'+(byId?'aid='+id.slice(2):'bvid='+id);
    const page=await get(api,['api.bilibili.com']);
    const {data}=video.parse(JSON.parse(page.content));
    if (byId ? String(data.aid)!==id.slice(2) : data.bvid!==id) return;
    const title=clean(data.title,180);
    if (title) return {site:'B站',url,title,author:clean(data.owner?.name,96),
      description:clean(data.desc,480),durationSeconds:data.duration};
  });
  if (card) return card;
  const page=landing && !landing.resolvedOnly ? landing : await get(url,biliHosts);
  if (shareTarget(page.url)?.url===url) return meta(page,'B站',url);
}
