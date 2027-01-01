import { startControlAuth } from './control-auth.js';
import { createServer } from 'node:http';
import { ControlBuild } from './runtime/control-build.js';
import { Socket } from 'node:net';
import { z } from 'zod';
import { checkConsole, launcher, port, values } from './launch.js';
import { PiSession } from './pi-session.js';
import { BotSupervisor } from './runtime/supervisor.js';
import { bridgeMutationTimeoutMs,importTransferMs, mutationTimeoutMs, Unavailable, type Result } from './runtime/ipc.js';

// Keep the launch environment out of snapshots and all browser requests.
const launchEnv={...process.env};
const hosted=process.env.POT_CONTROL_HOST_PROTOCOL==='1' && !!process.send;
delete process.env.POT_CONTROL_HOST_PROTOCOL;
delete launchEnv.POT_CONTROL_HOST_PROTOCOL;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.OPENAI_API_KEY;
const piSession=values.bridges ? new PiSession(launchEnv) : undefined;
let authority='';
let auth:ReturnType<typeof startControlAuth>|undefined;
let stopping=false;
let validating=false;
let announced=false;
let upgradeWarning=0;
const build=new ControlBuild(values['api-only']);
const runtime=new BotSupervisor(launchEnv,process.argv.slice(2),()=>{
  if (announced) return;
  announced=true;
  console.log('Pot http://'+authority+'/');
},()=>build.refresh());

const server = createServer({ requestTimeout: importTransferMs, headersTimeout: 8000 }, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; frame-src http://127.0.0.1:*; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  const json = (status: number, value: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };
  const host = req.headers.host;
  if (host !== authority && host !== authority.replace('127.0.0.1', 'localhost')) return json(403, {});
  if (req.headers.origin && req.headers.origin !== 'http://' + host) return json(403, {});
  const path = req.url ?? '';
  if (path==='/' && req.method==='GET' && values['api-only']) return json(404,{error:'当前仅启用管理 API。'});
  if (path==='/' && req.method==='GET' && build.site.version==='unavailable')
    return json(503,{error:'管理台页面资源不完整，请检查构建产物。'});
  const asset = build.site.assets.get(path);
  if (asset && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': asset.mime + '; charset=utf-8' });
    return res.end(asset.content);
  }
  if (!path.startsWith('/api/') || req.headers['x-pot'] !== 'admin') return json(403, {});
  const caller=auth?.authorize(req.headers.authorization);
  if (!caller) {
    if (path==='/api/health' && req.method==='GET')
      res.setHeader('X-Pot-Control',hosted?'hosted':runtime.requiresFullRestart?'outdated':'pot');
    return json(401,{error:'请先登录本机管理台。'});
  }
  if (stopping) return json(503,{error:'管理服务正在关闭。'});
  if (path==='/api/health' && req.method==='GET') {
    return json(200,{...runtime.status(),hosted,piLogin:piSession?.pending,piLoginFailure:piSession?.lastFailure});
  }
  const control=()=>({
    siteVersion:build.site.version,canRestart:!validating && runtime.canRestart,instanceId:runtime.instanceId,runtime:runtime.snapshot(),
    piWeb:!!piSession?.available,reverse:'ws://'+authority+'/onebot',
  });
  const status=()=>json(200,{...control(),runtimeOnly:true,modelReady:false,sending:false});
  const respond=(result:Result)=>{
    switch(result.kind) {
      case 'state': return json(200,{...result.data,...control()});
      case 'data': return json(200,result.data);
      case 'markdown':
        res.writeHead(200,{'Content-Type':'text/markdown; charset=utf-8',
          'Content-Disposition':'attachment; filename="pot-usage.md"'});
        return res.end(result.text);
      case 'image':
        res.writeHead(200,{'Content-Type':result.mime,'Content-Length':result.bytes.length});
        return res.end(result.bytes);
      case 'unchanged': res.writeHead(204);return res.end();
      case 'error': return json(result.status,{error:result.error});
    }
  };
  const header=req.headers['x-pot-view'];
  const view=header==='compact'||header==='plugins'||header==='interest' ? header : 'full';
  try {
    if (req.method==='GET' && path==='/api/state') {
      if (!runtime.ready) return status();
      const version=req.headers['x-pot-version'];
      const delta=req.headers['x-pot-delta'];
      const [generation,usage]=typeof delta==='string' ? delta.split(':',2) : [];
      // A worker restart invalidates both the log offsets and the usage revision.
      const same=delta===undefined || generation===runtime.instanceId;
      const cursor=same && usage && version && /^\d+$/.test(usage) && typeof version==='string' &&
        /^\d+$/.test(version) && Number.isSafeInteger(+version) && Number.isSafeInteger(+usage)
        ? {version:+version,usage:+usage} : undefined;
      return respond(await runtime.request({
        kind:'state',view,version:same && typeof version==='string' ? version : undefined,cursor,
      }));
    }
    const requests=/^\/api\/usage-requests(?:\?before=([1-9]\d{0,15}))?$/.exec(path);
    if (requests && req.method==='GET') {
      const before=requests[1]===undefined ? undefined : Number(requests[1]);
      if (before!==undefined && !Number.isSafeInteger(before)) return json(400,{error:'无效的请求记录位置。'});
      return respond(await runtime.request({kind:'usage-requests',before}));
    }
    const sticker=/^\/api\/stickers\/(global|[a-f0-9]{64})\/([a-f0-9]{64})$/.exec(path);
    if (sticker && req.method==='GET')
      return respond(await runtime.request({kind:'sticker',scope:sticker[1]!,digest:sticker[2]!}));
    const image=/^\/api\/images\/([a-f0-9]{64})$/.exec(path);
    if (image && req.method==='GET') return respond(await runtime.request({kind:'image',digest:image[1]!}));
    if (req.method !== 'POST' || req.headers.origin !== 'http://' + host ||
        req.headers['content-type'] !== 'application/json') return json(403, {});
    // A body uploaded across a restart cannot mutate the replacement.
    const generation=runtime.instanceId;
    const admitted=runtime.ready;
    const importing=path==='/api/sticker-import';
    const limit=importing ? 12*1024*1024 : 16384;
    const chunks = [];
    let bytes = 0;
    const timer=setTimeout(()=>req.destroy(),importing ? importTransferMs : 10_000);
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > limit) return json(413, { error: '请求过大。' });
        chunks.push(chunk);
      }
    } finally { clearTimeout(timer); }
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (stopping) return json(503,{error:'管理服务正在关闭。'});
    // Recheck after reading the body in case the session expired or was
    // revoked while a large upload was in progress.
    if (!auth?.authorize(req.headers.authorization)) return json(401,{error:'登录已失效。'});
    if (path==='/api/logout') {
      if (caller!=='session') return json(403,{});
      auth.revoke(req.headers.authorization!);
      return json(200,{closed:true});
    }
    if (path==='/api/session') {
      if (caller!=='owner') return json(403,{});
      z.strictObject({}).parse(body);
      return json(200,{session:auth.issue()});
    }
    if(path==='/api/pi-session'){
      z.strictObject({}).parse(body);
      if(!piSession?.available)return json(409,{error:'请使用完整 Pi Bridge 和 --pi 启动。'});
      try {return json(200,await piSession.open('http://'+host));}
      catch {return json(503,{error:'Pi 登录服务启动失败，请检查 Pi 安装和配置。'});}
    }
    if(path==='/api/pi-session-close'){
      const {ticket}=z.strictObject({ticket:z.uuid()}).parse(body);
      await piSession?.close(ticket);
      return json(200,{closed:true});
    }
    if (generation!==runtime.instanceId) return json(409,{error:'机器人已重启，请刷新后重试。'});
    if (path==='/api/restart') {
      z.strictObject({}).parse(body);
      const instanceId=runtime.instanceId;
      const busy=()=>json(409,{error:'机器人正在启动或重启，请稍后再试。'});
      if (validating || !runtime.canRestart) return busy();
      const allowFull=hosted && req.headers['x-pot-full-restart']==='cli';
      if (allowFull) {
        validating=true;
        let ready;
        try { ready=await build.replacementReady(); }
        finally { validating=false; }
        if (stopping || res.destroyed) return;
        if (!ready) return json(409,{code:'CONTROL_BUILD_INVALID',
          error:'构建缺失、检查超时或文件在检查期间发生变化。请检查构建后重试。'});
        if (instanceId!==runtime.instanceId || !runtime.canRestart) return busy();
      }
      if (!runtime.restart()) {
        if (!runtime.requiresFullRestart) return busy();
        if (allowFull && process.connected) {
          stopping=true;
          res.once('finish',()=>process.send?.({type:'replace-control'}));
          res.once('close',()=>{if (!res.writableFinished && !shutdown) stopping=false;});
          return json(202,{restarting:true,instanceId,full:true});
        }
        if (!hosted && req.headers['x-pot-full-restart']==='cli')
          return json(409,{code:'CONTROL_HOST_REQUIRED',error:'当前管理程序未由 Pot Host 托管。请先停止旧版管理服务，再运行 '+launcher+' 完整启动 Pot。'});
        return json(409,{code:'CONTROL_RESTART_REQUIRED',
          error:'管理程序或通信协议已变化，请在启动目录运行 '+launcher+' restart 完整重启 Pot。'});
      }
      void piSession?.close();
      return json(202,{restarting:true,instanceId});
    }
    if (!admitted) throw new Unavailable();
    const timeout=importing ? mutationTimeoutMs : path==='/api/bridge-settings' ? bridgeMutationTimeoutMs : undefined;
    const deadline=timeout ? Date.now()+timeout-2000 : undefined;
    const result=await runtime.request({kind:'post',action:path.slice(5),body,view,deadline});
    if (result.kind==='state' && path==='/api/clear' && body?.channel==='log') runtime.clearLog();
    return respond(result);
  } catch (err) {
    if (err instanceof Unavailable) {
      if (!runtime.ready && req.method==='GET' && path==='/api/state') return status();
      return json(503,{error:'机器人暂时不可用，请刷新后检查操作结果。'});
    }
    if (err instanceof SyntaxError || err instanceof z.ZodError) return json(400,{error:'输入格式有误。'});
    return json(500,{error:'后台操作失败，请检查本地配置。'});
  }
});

server.on('upgrade',(req,socket,head)=>{
  socket.on('error',()=>socket.destroy());
  const host=req.headers.host;
  const local=host===authority || host===authority.replace('127.0.0.1','localhost');
  if (!(socket instanceof Socket) || req.method!=='GET' || req.url!=='/onebot' ||
      !local || req.headers.origin ||
      String(req.headers['x-client-role']).toLowerCase()!=='universal') {
    if (req.url?.startsWith('/onebot') && Date.now()-upgradeWarning>60000) {
      upgradeWarning=Date.now();
      console.warn('OneBot 反向连接被拒绝，请使用 /onebot、Universal 角色和 Authorization Bearer 请求头。');
    }
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if (!runtime.upgrade(socket,req.headers,head) && !socket.destroyed)
    socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nConnection: close\r\n\r\n');
});
// A second launcher can win the port during the build. Direct Node and
// portable launches also reach this path without the source preflight.
async function bindError(error:NodeJS.ErrnoException) {
  try {
    if (error.code==='EADDRINUSE' && port!==0) return await checkConsole(true);
    console.error('Pot 管理台无法监听 127.0.0.1:'+port+'（'+(error.code ?? '未知错误')+'）。');
    process.exitCode=1;
  } finally {
    // An IPC message listener would otherwise keep an unbound Control alive.
    if (hosted && process.connected) process.disconnect();
  }
}
server.once('error',bindError);
server.listen(port,'127.0.0.1',()=>{
  server.off('error',bindError);
  const addr=server.address();
  if (!addr || typeof addr==='string') throw new Error('Failed to bind local console.');
  authority='127.0.0.1:'+addr.port;
  try { auth=startControlAuth(addr.port); }
  catch {
    console.error('无法建立本机管理凭据，请检查用户目录下 .pot-control 的权限。');
    server.close();
    process.exitCode=1;
    if (process.connected) process.disconnect();
    return;
  }
  if(hosted)process.send?.({type:'control-listening',port:addr.port});
  runtime.start();
});

let shutdown:Promise<void>|undefined;
function stop(drain=false) {
  if(shutdown){if(!drain)void runtime.stop(false);return shutdown;}
  stopping=true;
  auth?.close();
  auth=undefined;
  const closed=new Promise<void>(resolve=>server.close(()=>resolve()));
  server.closeAllConnections();
  shutdown=Promise.allSettled([runtime.stop(drain),piSession?.close()]).then(async results=>{
    await closed;
    const ok=results.every(result=>result.status==='fulfilled');
    if(!ok)process.exitCode=1;
    if(hosted && process.connected)await new Promise<void>(resolve=>{
      process.send?.({type:'control-stopped',ok},()=>{
        if (process.connected) process.disconnect();
        resolve();
      });
    });
  });
  return shutdown;
}
process.on('message',(message:{type?:unknown;drain?:unknown})=>{
  if(message?.type==='shutdown-control')void stop(message.drain===true);
});
process.once('disconnect',()=>void stop(false));
process.once('SIGINT',()=>void stop(false));
process.once('SIGTERM',()=>void stop(false));
