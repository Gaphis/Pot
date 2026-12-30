import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { LoginFlow } from './auth-flow.js';
import { configurePiNetwork } from './pi-network.js';
import { isLoginTarget,openLoginBrowser,windowsBrowser } from './login-browser.js';
import { sttDefault,speechAdapter } from './pi-speech.js';
import { agentAssignments,agentRole,inheritFrom,modelSchema,thinkingLevel } from '../../../../bridge/protocol.js';
import { drawingAdapter } from './pi-drawing.js';
import { searchAdapter } from './search.js';
import { defaultModel,readAssignments,saveAssignments,thinkingOptions } from './agent-models.js';

// Ephemeral, loopback-only Pi service. The parent can open/close the frame but
// never handles the API key, browser redirect, OAuth credential or device code.
const parent=z.string().regex(/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/).parse(process.argv[2]);
if(!process.send)throw new Error('Start the authentication frame from the host');
const ticket=randomUUID();
const settings=SettingsManager.create(process.cwd());
configurePiNetwork(settings);
const runtime=await ModelRuntime.create({allowModelNetwork:false});
const files=new Map<string,{content:Buffer;mime:string}>();
for(const [file,mime] of [['index.html','text/html'],['auth.css','text/css'],['auth.js','text/javascript']] as const){
  files.set(file==='index.html'?'/':'/'+file,{content:readFileSync(new URL('../../../../bridge/web/'+file,import.meta.url)),mime});
}
const id=modelSchema.shape.provider;
const empty=z.strictObject({});
const login=z.strictObject({provider:id,method:z.enum(['oauth','api_key'])});
const providerOnly=z.strictObject({provider:id});
const answer=z.strictObject({id:z.uuid(),value:z.string().max(12288)});
const openTarget=z.strictObject({id:z.uuid()});
const pick=providerOnly.extend({model:modelSchema.shape.model,thinkingLevel:thinkingLevel.nullish()});
let flow:LoginFlow|undefined;
let reportedStage:string|undefined;
let busy=false;
let host='';
let closed=false;
const timeout=setTimeout(()=>void shutdown(),20*60*1000);
function providers(){
  return runtime.getProviders().filter(p=>id.safeParse(p.id).success);
}
async function catalog(){
  const stored=new Set((await runtime.listCredentials()).map(c=>c.providerId));
  const rows=providers().map(p=>{
    const status=runtime.getProviderAuthStatus(p.id);
    return {id:p.id,name:p.name,oauth:!!p.auth.oauth,apiKey:!!p.auth.apiKey?.login,
      configured:status.configured,stored:stored.has(p.id),count:runtime.getModels(p.id).length};
  });
  return {providers:rows,provider:settings.getDefaultProvider(),model:settings.getDefaultModel(),windowsBrowser};
}
const server=createServer({requestTimeout:10000,headersTimeout:8000},async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors "+parent);
  const json=(status:number,data:object)=>{
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify(data));
  };
  const fail=(code:number,error:string)=>json(code,{error});
  if(closed || req.headers.host!==host)return json(403,{});
  const path=req.url??'';
  const file=files.get(path);
  if(req.method==='GET' && file){
    res.writeHead(200,{'Content-Type':file.mime+'; charset=utf-8'});
    return res.end(file.content);
  }
  if(req.method!=='POST' || req.headers.origin!=='http://'+host ||
    req.headers['x-pi-session']!==ticket || req.headers['content-type']!=='application/json')return json(403,{});
  timeout.refresh();
  try {
    const chunks:Buffer[]=[];
    let bytes=0;
    for await(const chunk of req){
      if((bytes+=chunk.length)>16384)return fail(413,'输入过长。');
      chunks.push(chunk);
    }
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(path==='/status'){
      empty.parse(body);
      const stage=flow?.running?flow.currentStage:undefined;
      if(stage!==reportedStage && process.connected){
        reportedStage=stage;
        process.send?.({type:'pi-stage',provider:flow?.snapshot().provider,stage});
      }
      return json(200,flow?.snapshot()??{phase:'idle'});
    }
    if(path==='/cancel'){
      empty.parse(body);
      await flow?.cancel();
      return json(200,{ok:true});
    }
    if(path==='/open-browser'){
      const {id}=openTarget.parse(body);
      const link=flow?.browserTarget(id);
      if(!windowsBrowser || !flow || !link || !isLoginTarget(flow.snapshot().provider,link))
        return fail(409,'没有可打开的本次授权链接。');
      if(busy)return fail(409,'正在打开浏览器，请稍候。');
      busy=true;
      try {
        if(!await openLoginBrowser(flow,id))return fail(502,'无法启动 Windows 浏览器，请复制链接到浏览器地址栏。');
        return json(200,{ok:true});
      }finally{busy=false;}
    }
    if(path==='/answer'){
      const input=answer.parse(body);
      if(!flow?.answer(input.id,input.value))return fail(400,'步骤已过期或输入不符合要求。请使用实际值，不支持命令或环境变量。');
      return json(200,{ok:true});
    }
    if(busy || flow?.running)return fail(409,'请先完成或取消当前操作。');
    busy=true;
    try {
      if(path==='/agents'){
        empty.parse(body);
        const choices=runtime.getAvailableSnapshot();
        const models=providers().flatMap(p=>{
          const available=choices.filter(m=>m.provider===p.id && modelSchema.shape.model.safeParse(m.id).success)
            .map(m=>({id:m.id,images:m.input.includes('image'),draw:!!drawingAdapter(m),stt:!!speechAdapter(m),search:searchAdapter(m)?.profile.label,...thinkingOptions(settings,m)}));
          return available.length?[{id:p.id,name:p.name,models:available}]:[];
        });
        return json(200,{roles:agentRole.options,inheritFrom,sttDefault,defaultModel:defaultModel(settings),
          agents:readAssignments(),providers:models});
      }
      if(path==='/agents/save'){
        const {agents}=z.strictObject({agents:agentAssignments}).parse(body);
        if(!await saveAssignments(runtime,settings,agents))
          return fail(400,'请检查模型的登录状态、图片输入能力和推理级别。');
        return json(200,{ok:true});
      }
      if(path==='/catalog' || path==='/sync'){
        empty.parse(body);
        if(path==='/sync')await runtime.refresh({allowNetwork:false});
        return json(200,await catalog());
      }
      if(path==='/login'){
        const {provider,method}=login.parse(body);
        const p=runtime.getProvider(provider);
        if(!p || !(method==='oauth'?p.auth.oauth:p.auth.apiKey?.login))return fail(400,'提供商不支持这种登录方式。');
        flow=new LoginFlow(provider,method,failure=>{
          if(process.connected)process.send?.({type:'pi-login',provider,failure});
        });
        flow.start(async interaction=>{
          try {
            await runtime.login(provider,method,interaction,{getDeviceId:()=>settings.getOrCreateDeviceId()});
          } finally {await settings.flush();}
          // Restore dynamic catalogs when a provider only lists models after login.
          if(!runtime.getModels(provider).length && !interaction.signal?.aborted){
            await runtime.refresh({providers:[provider],signal:AbortSignal.timeout(12000)}).catch(()=>{});
          }
        });
        return json(200,{ok:true});
      }
      if(path==='/logout'){
        const {provider}=providerOnly.parse(body);
        if(!runtime.getProvider(provider) || !(await runtime.listCredentials()).some(x=>x.providerId===provider))
          return fail(400,'Pi 没有保存这个提供商的凭据。');
        await runtime.logout(provider);
        return json(200,{ok:true});
      }
      if(path==='/models' || path==='/refresh'){
        const {provider}=providerOnly.parse(body);
        if(!runtime.getProvider(provider))return fail(400,'找不到提供商。');
        if(path==='/refresh'){
          const result=await runtime.refresh({providers:[provider],signal:AbortSignal.timeout(12000)});
          if(result.aborted || result.errors.size)return fail(502,'刷新失败，请检查提供商和网络。');
        }
        const choices=await runtime.getAvailable(provider);
        return json(200,{models:choices.map(m=>({id:m.id,name:m.name,images:m.input.includes('image'),...thinkingOptions(settings,m)}))});
      }
      if(path==='/select'){
        const {provider,model,thinkingLevel:level}=pick.parse(body);
        const selected=runtime.getProvider(provider) && (await runtime.getAvailable(provider)).find(m=>m.id===model);
        if(!selected)
          return fail(400,'请先登录并选择可用的对话模型。');
        if(level && !thinkingOptions(settings,selected).levels.includes(level))
          return fail(400,'此模型不支持该推理级别。');
        if(level===null)settings.removeModelThinkingLevel(provider,model);
        else if(level)settings.setModelThinkingLevel(provider,model,level);
        settings.setDefaultModelAndProvider(provider,model);
        await settings.flush();
        if(settings.drainErrors().length)throw new Error('Settings write failed');
        return json(200,{ok:true});
      }
      return json(404,{});
    } finally {busy=false;}
  } catch(err){
    if(err instanceof SyntaxError || err instanceof z.ZodError)return fail(400,'输入格式不正确。');
    return fail(500,'Pi 操作失败，请检查配置和网络。');
  }
});
async function shutdown(){
  if(closed)return;
  closed=true;
  clearTimeout(timeout);
  server.close();
  server.closeAllConnections();
  await flow?.cancel();
  await runtime.settleCredentialWrites();
  await settings.flush();
  process.exit(0);
}
process.once('disconnect',shutdown);
process.once('SIGTERM',shutdown);
process.once('SIGINT',shutdown);
server.listen(0,'127.0.0.1',()=>{
  const address=server.address();
  if(!address || typeof address==='string' || !process.connected)return void shutdown();
  host='127.0.0.1:'+address.port;
  process.send?.({port:address.port,ticket});
});
