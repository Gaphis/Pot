import { z } from 'zod';
import { BridgeError } from '../../shared/errors.js';
import { documentTitle, outputFormats, validDocument, type DocumentSegment } from '../../shared/documents.js';
import { invalidTool, type ToolOutcome } from '../tools.js';
import { chat, type ChatHost, type MainToolRegistry } from './host.js';

const id=z.string().regex(/^d_[a-f0-9]{24}$/);
const create=z.strictObject({
  title:documentTitle,format:outputFormats,content:z.string().min(1).max(16384),send:z.boolean().optional(),
});
function asFile(args:z.infer<typeof create>):DocumentSegment {
  return {type:'document',name:args.title+'.'+args.format,data:Buffer.from(args.content,'utf8')};
}

async function send(host:ChatHost,file:string|DocumentSegment,signal:AbortSignal):Promise<ToolOutcome> {
  const {last}=host.turn;
  const store=host.documents!;
  let key=typeof file==='string' ? file : undefined;
  const check=()=>{
    signal.throwIfAborted();
    if (!host.active()) throw new BridgeError('QQ_DENIED','Document tool revoked.');
    host.check('document_send',signal);
    if (key) store.check(last,key);
  };
  check();
  try {
    const outgoing=typeof file==='string' ? store.generated(last,file) : file;
    await host.send([outgoing],signal,undefined,undefined,()=>{
      check();
      // Keep new bytes private to this invocation until outbound review passes.
      key??=store.create(last,host.turn.context.triggers,outgoing);
    });
  } catch(error) {
    const code=error instanceof BridgeError ? error.code : undefined;
    const cancelled=signal.aborted || code==='QQ_DENIED' || code==='CANCELLED';
    if (key && (code==='OUTBOUND_BLOCKED' || (typeof file!=='string' && cancelled))) store.discard(last,key);
    // Never retry after an ambiguous final send. Only a rejected upload
    // or a known unsupported action can be replaced with a text notice.
    if (code!=='DOCUMENT_UPLOAD') throw error;
    check();
    await host.send([{type:'text',text:'平台没有接受文件上传，文件还在本次会话里，可以稍后让我重发。'}],
      signal,undefined,undefined,check);
  }
  return {kind:'handled',outcome:'replied'};
}

export function registerDocuments(tools:MainToolRegistry) {
  tools.register({
    name:'document_read',title:'读取本人附件',
    description:'仅在提问者主动要求阅读、总结或查找文档时，从 documents 选本人资源 id。source 与 attachment 均从 0 开始。query 定位短语，PDF 可指定 page（从 1 开始）。TXT、Markdown、CSV、JSON、PDF、DOCX，仅提取文本。禁止读取本机路径或外部链接。',
    schema:z.strictObject({id,query:z.string().trim().min(1).max(80).optional(),page:z.int().min(1).max(120).optional()}),
    isAvailable:t=>!!t.documentEnabled && !!t.documentOptions?.length,
    validate:(a,t)=>!!t.documentOptions?.some(d=>d.id===a.id && (!a.page || d.format==='pdf')),
    timeoutMs:90000,
    execute:({id:key,query,page},ctx)=>{
      const host=chat(ctx.host),store=host.documents;
      if (!store) invalidTool();
      const {last}=host.turn;
      const view=host.view();
      return {kind:'defer',name:'文档读取',acknowledgement:'我看一下这份文档。',run:async(signal,progress)=>{
        const check=()=>{host.check('document_read',signal);store.check(last,key);};
        check();
        progress('asset');
        let result;
        try {result=await store.read(last,key,query,signal,page);}
        catch {
          check();
          return [{type:'text',text:'这份文件没能读出来，请检查格式、大小和是否加密后再发一次。'}];
        }
        check();
        if (result.status==='no_text') return [{type:'text',text:'没有提取到可读文字，扫描件可以直接发图片。'}];
        progress('writing');
        const reply=await host.answer(view,'document_read',result,signal);
        check();
        return reply;
      }};
    },
  });
  tools.register({
    name:'document_create',title:'生成文本文件',
    description:'仅在提问者明确要求制作文件时生成 TXT、Markdown、CSV 或 JSON。title 只填简短标题，不含路径或扩展名。content 写完整正文，禁止凭据、隐私或表格公式。默认发回当前会话，仅暂存时填 send:false。',
    schema:create,isAvailable:t=>!!t.documentEnabled,
    validate:a=>validDocument(asFile(a)),
    execute:async (args,ctx)=>{
      const host=chat(ctx.host),store=host.documents;
      if (!store) invalidTool();
      const {last,context}=host.turn;
      const file=asFile(args);
      if (args.send===false) {
        store.create(last,context.triggers,file);
        return {kind:'deliver',segments:[{type:'text',text:'文件已暂存，一小时内可以在这里让我发给你。'}]};
      }
      try {host.check('document_send',ctx.signal);}
      catch(error) {
        ctx.signal.throwIfAborted();
        if (!ctx.allowed() || !host.active() || !(error instanceof BridgeError) || error.code!=='QQ_DENIED') throw error;
        store.create(last,context.triggers,file);
        return {kind:'deliver',segments:[{type:'text',text:'文件已暂存，当前会话没有开启文件发送。'}]};
      }
      return send(host,file,ctx.signal);
    },
  });
  tools.register({
    name:'document_send',title:'重发本人生成的文件',
    description:'提问者明确要求发送或重发时，用 documents 中 generated 为 true 的本人文件 id，发回原会话。不能转发上传的附件。',
    schema:z.strictObject({id}),
    isAvailable:t=>!!t.documentEnabled && !!t.documentOptions?.some(d=>d.generated),
    validate:(a,t)=>!!t.documentOptions?.some(d=>d.id===a.id && d.generated),
    execute:({id},ctx)=>send(chat(ctx.host),id,ctx.signal),
  });
}
