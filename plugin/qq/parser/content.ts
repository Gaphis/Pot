import { maxEmbeddedText, maxQuoteDepth, type EmbeddedMessage, type IncomingSegment, type SegmentOrigin } from '../../../shared/channel.js';
import { decodeInline } from '../codec/inline.js';
import { safeText, transcript } from '../transcript.js';
import { Attachments } from './attachments.js';
import { parseBody } from './registry.js';
import { element, type Element } from './schema.js';

const maxRows=128;
const labels:Partial<Record<IncomingSegment['type'],string>>={quote:'〔引用消息〕',forward:'〔合并转发〕',parallel:'〔并行消息〕',text:'〔聊天记录〕'};

// All parsers in a single envelope share the same budgets. Traversing a
// nested element cannot create a new trigger, routing identity or grant.
export function parseContent(id:string, root:Element,owner?:string,activity?:import('../../../shared/group-activity.js').ActivityDecoder) {
  const media=new Attachments(id);
  const embedded:EmbeddedMessage[]=[];
  const segments:IncomingSegment[]=[];
  let remaining=64, clipped=false;

  function bounded(text:string) {
    if (text.length<=maxEmbeddedText) return text;
    clipped=true;
    return text.slice(0,maxEmbeddedText).replace(/[\uD800-\uDBFF]$/,'');
  }

  function visit(item:Element,path:string,depth:number,scope:'root'|EmbeddedMessage['kind']) {
    const body=parseBody(item,activity);
    const inQuote=scope==='quote' || body.type==='quote';
    let inline:Map<string,IncomingSegment[]> | undefined;
    const bundle=body.composite && body.type!=='card' && transcript(body.text,(at,kind,url)=>{
      const segment=media.add({content_type:kind,url},at,inQuote ? 'quoted' : 'forwarded');
      if (!segment) return;
      inline ??= new Map();
      if (!inline.has(at)) inline.set(at,[]);
      inline.get(at)!.push(segment);
    },path,maxRows-embedded.length-(path ? 1 : 0));
    const type=bundle && !inQuote ? 'forward' : body.type;
    const decoded=bundle ? undefined : decodeInline(body.text,!!item.attachments?.length);
    const bodyText=decoded ? safeText(decoded.body) : path ? '〔聊天记录〕' : '〔合并转发〕';
    const inlineParts=decoded?.parts;
    const markers=inlineParts?.some(p=>p.type!=='text') ? inlineParts.slice(0,128).map(p=>
      p.type==='face' ? {type:p.type,id:p.id} : p.type==='mention' ? p : {type:p.type}) : undefined;
    if ((inlineParts?.length ?? 0)>128) clipped=true;
    const inForward=scope==='forward' || type==='forward' || !!bundle;
    const historical=scope==='quote' || (path && type==='quote') ? 'quoted' :
      inForward || scope==='message' ? 'forwarded' : undefined;
    const origin:SegmentOrigin=historical ?? (!bodyText || type==='unknown' ? 'placeholder' :
      type==='card' || type==='nudge' ? 'platform' : 'author');
    const preview=!bundle && body.preview;
    const combined=preview ? bodyText+' '+preview : bodyText;
    const text=path ? bounded(combined) : combined;
    const previewLength=preview && text===combined ? preview.length : undefined;
    if (path) {
      const kind=inQuote ? 'quote' : type==='forward' ? 'forward' : scope==='parallel' ? 'parallel' : 'message';
      embedded.push({path,kind,text});
    }
    const position=path ? {path} : {};
    if (text || type!=='text') segments.push({type,origin,...position,...(previewLength && {previewLength}),
      ...(markers && {inline:markers}),...(type==='card' && body.card && {card:body.card}),...(type==='card' && body.activity && {activity:body.activity})});
    if (previewLength) segments.push({type:'card',origin:historical ?? 'platform',...position,previewLength,card:body.card,...(body.activity && {activity:body.activity})});
    if (!body.composite) return {type,text};
    let offset=0;
    if (bundle) {
      clipped ||= bundle.clipped;
      for (const row of bundle.records) {
        if (embedded.length>=maxRows) { clipped=true; break; }
        row.text=bounded(row.text);
        embedded.push(row);
        segments.push({type:row.kind==='message' ? 'text' : row.kind,path:row.path,
          origin:inQuote || row.kind==='quote' ? 'quoted' : 'forwarded'});
        segments.push(...(inline?.get(row.path) ?? []));
        const head=row.path.slice(path ? path.length+1 : 0).split('.',1)[0];
        offset=Math.max(offset,Number(head));
      }
    }
    const quotedOwner=item.author?.member_openid ?? item.author?.user_openid;
    const trustedQuote=inQuote && path==='1' && !!owner && quotedOwner===owner && !item.author?.bot;
    for (const raw of item.attachments ?? []) {
      if (media.clipped) break;
      const segment=media.add(raw,path,inQuote ? 'quoted' : historical ?? 'author',!!bundle,trustedQuote);
      if (segment) segments.push(segment);
    }
    for (const [index,raw] of (item.msg_elements ?? []).entries()) {
      if (depth>=(inQuote ? maxQuoteDepth : 4) || remaining--<=0 || embedded.length>=maxRows) { clipped=true; break; }
      const child=element.safeParse(raw).data ?? {message_type:-1};
      const next=(path ? path+'.' : '')+(index+1+offset);
      visit(child,next,depth+1,inQuote ? 'quote' : inForward ? 'forward' :
        type==='parallel' && (scope==='root' || scope==='parallel') ? 'parallel' : 'message');
    }
    return {type,text};
  }

  const {text,type}=visit(root,'',0,'root');
  // A parallel upload is current only in an unambiguous parallel envelope.
  if (media.documents.length && embedded.some(row=>row.kind!=='parallel')) {
    const nested=new Set(media.assets.filter(a=>a.path).map(a=>a.id));
    const trusted=new Set(media.documents.filter(d=>d.quoted).map(d=>d.id));
    for (const doc of media.documents) {
      if (!nested.has(doc.id)) continue;
      if (!trusted.has(doc.id)) media.assets.find(a=>a.id===doc.id)!.description='嵌套文件不支持解析';
    }
    media.documents.splice(0,media.documents.length,...media.documents.filter(d=>d.quoted || !nested.has(d.id)));
  }
  const fallback=type==='text' && !embedded.length ? '' : labels[type] ?? '';
  return {text:text || fallback,type,segments,embedded,media,clipped:clipped || media.clipped};
}
