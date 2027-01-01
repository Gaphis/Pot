import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { InputError } from '../transport/lifecycle.js';
import { oneBotMaxPayload } from '../../plugin/onebot11/codec.js';
import { shutdownBudget, workerLimit, type ControlMessage, type Query, type Result, type RuntimeMessage } from './ipc.js';
import type { openBot } from './bot.js';

if (!process.send) throw new Error('Start Pot through the admin server.');
const inbound = new WebSocketServer({noServer:true, maxPayload:oneBotMaxPayload, perMessageDeflate:false});
let bot: Awaited<ReturnType<typeof openBot>> | undefined;
let closing = false;
let interruptDrain: (()=>void) | undefined;

function send(message:RuntimeMessage) {
  if (process.connected) process.send?.(message, err => { if (err) void stop(false); });
}

async function handle(query:Query,commandId:number):Promise<Result> {
  if (!bot || closing) return {kind:'error',status:503,error:'机器人正在重启。'};
  const {manager}=bot;
  try {
    if (query.kind==='usage-requests') return {kind:'data',data:manager.meter.requestPage(query.before)};
    if (query.kind==='sticker') {
      const image=await manager.stickers.preview(query.scope,query.digest);
      return image ? {kind:'image',...image} : {kind:'error',status:404,error:'表情包已移除或文件校验失败。'};
    }
    if (query.kind==='image') {
      const image=await manager.readImage(query.digest);
      return image ? {kind:'image',mime:image.mimeType,bytes:image.bytes}
        : {kind:'error',status:404,error:'图片已过期或不在当前消息列表中。'};
    }
    if (query.kind==='state') {
      if (manager.meter.rollDay()) manager.version++;
      if (query.version===String(manager.version)) return {kind:'unchanged'};
    } else {
      if (query.action==='usage-stats') return {kind:'data',data:await manager.meter.consoleReport(query.body)};
      if (query.action==='usage-export') {
        const text=await manager.meter.consoleReport(query.body,true);
        if (typeof text!=='string') throw Error('Missing usage export.');
        return {kind:'markdown',text};
      }
      if (query.action==='sticker-retained') return {kind:'data',data:manager.stickers.retained(query.body)};
      if (query.action==='sticker-list') return {kind:'data',data:manager.stickers.list(query.body)};
      if (query.action==='archive-retained') return {kind:'data',data:await manager.retainedArchives(query.body)};
      if (query.action==='activity-history') return {kind:'data',data:manager.activityHistory(query.body)};
      if (query.action==='group-messages') return {kind:'data',data:manager.groupMessages(query.body)};
      if (query.action==='profile-read') return {kind:'data',data:manager.profileDetail(query.body)};
      await manager.action(query.action,query.body,query.deadline,commandId);
    }
    return {kind:'state',data:bot.snapshot(query.view,query.kind==='state' ? query.cursor : undefined)};
  } catch (error) {
    if (error instanceof InputError) return {kind:'error',status:400,error:error.message};
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      return {kind:'error',status:400,error:'输入格式有误。'};
    return {kind:'error',status:500,error:'后台操作失败，请检查本地配置。'};
  }
}

function upgrade(message:Extract<ControlMessage,{type:'upgrade'}>,socket:Socket) {
  const manager=bot?.manager;
  if (closing || !manager?.accepts(message.headers.authorization)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const req=new IncomingMessage(socket);
  req.method='GET';
  req.url='/onebot';
  req.headers=message.headers;
  inbound.handleUpgrade(req,socket,message.head,ws=>manager.attach(ws));
  socket.resume();
}

async function stop(drain:boolean) {
  if (closing) {
    // A terminal shutdown supersedes a requested worker restart. Let the
    // original stop path save and close exactly once before the kill deadline.
    if (!drain) interruptDrain?.();
    return;
  }
  closing=true;
  const force=setTimeout(()=>process.exit(1),workerLimit(drain));
  force.unref();
  try {
    if (drain && bot) {
      let timer:NodeJS.Timeout | undefined;
      const limit=new Promise<boolean>(resolve=>{
        interruptDrain=()=>resolve(true);
        timer=setTimeout(interruptDrain,shutdownBudget.drain);
      });
      try {
        const expired=await Promise.race([bot.manager.drain().then(()=>false),limit]);
        send({type:'saving',expired});
      } finally {interruptDrain=undefined;clearTimeout(timer);}
    }
  } catch {
    send({type:'saving',expired:true});
  }
  try {
    await bot?.close();
    process.exit(process.exitCode ? 1 : 0);
  } catch {
    send({type:'failed',stage:'shutdown'});
    process.exit(1);
  }
}

type Restore=Extract<ControlMessage,{type:'restore'}>;
let restored:(message:Restore)=>void;
const restore=new Promise<Restore>(resolve=>{restored=resolve;});
process.on('message',async (message:ControlMessage,socket)=>{
  switch(message.type) {
    case 'restore': return restored(message);
    case 'stop': return stop(message.drain);
    case 'upgrade':
      if (socket instanceof Socket) {
        socket.on('error',()=>socket.destroy());
        try { upgrade(message,socket); } catch { socket.destroy(); }
      }
      return;
    case 'request': {
      const result=await handle(message.query,message.id);
      if (!closing) send({type:'response',id:message.id,result});
    }
  }
});

process.once('disconnect',()=>void stop(false));
process.once('SIGINT',()=>void stop(false));
process.once('SIGTERM',()=>void stop(false));

try {
  const {openBot}=await import('./bot.js');
  bot=await openBot({
    connecting:timeoutMs=>send({type:'connecting',timeoutMs}),
    canRestart:()=>!closing && process.connected,
    restart:()=>send({type:'restart'}),
    health:health=>send({type:'health',health}),
  });
  send({type:'boot'});
  const initial=await restore;
  const session=initial.onebot;
  delete initial.onebot;
  bot.manager.restore(true,session,value=>send({type:'onebot',session:value}));
  send({type:'ready',health:bot.health()});
} catch {
  // Do not serialize configuration errors, auth material or raw provider output.
  send({type:'failed',stage:'start'});
  process.exitCode=1;
  await stop(false);
}
