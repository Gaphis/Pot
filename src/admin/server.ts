import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { loadConfig } from '../harness/config.js';
import { ModelRouter } from '../harness/models.js';
import { PiProvider } from '../harness/pi-provider.js';
import { agentRole,piTargetFor,type PiSelection } from '../bridge/protocol.js';
import { comfyProviders } from '../plugin/comfyui/index.js';
import { localVoice } from './local-voice.js';
import { ImageCache } from './images.js';
import { WebAgent, WebLookup } from '../harness/web.js';
import { Controller, InputError } from './controller.js';
import { PiSession } from './pi-session.js';
import { ModelContexts } from './model-contexts.js';

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '8787' },
  profile: { type: 'string', default: 'deepseek' },
  'onebot-send': { type: 'boolean', default: false },
  'qq-images': { type: 'boolean', default: false },
  'qq-search': { type:'boolean', default:false },
  'qq-private-send': { type: 'boolean', default: false },
  'enable-deepseek': { type: 'boolean', default: false },
  'enable-openai': { type: 'boolean', default: false },
  pi: { type:'boolean', default:false },
  settings: { type: 'string' },
} });
const port = z.coerce.number().int().min(0).max(65535).parse(values.port);
const instanceId = randomUUID();
// Keep the launch environment private. The rest of the host runs with provider
// credentials removed from process.env after starting the bridge.
const launchEnv = { ...process.env };
const piSession=values.pi?new PiSession(launchEnv):undefined;
const root = fileURLToPath(new URL('../../config/', import.meta.url));
const config = loadConfig(root + 'harness.json');
const limits = config.profiles[values.profile];
if (!limits || !Object.hasOwn(config.profiles,values.profile)) throw new Error('Unknown model profile.');
const enabled = { deepseek: values['enable-deepseek'], openai: values['enable-openai'] };
if (values['qq-private-send'] && values['onebot-send']) throw new Error('Choose a single send mode.');
const cacheFolder = resolve(root, '../tmp/qq-images');
const imageRoot = values['qq-images'] ? cacheFolder : undefined;
let selection:PiSelection|undefined;
let pi:PiProvider|undefined;
if(values.pi){
  if(enabled.deepseek || enabled.openai)throw new Error('Choose --pi or explicit providers.');
  try {
    pi=new PiProvider('pi',imageRoot);
    selection=await pi.selection();
  } catch {
    console.error('Pi Bridge 未就绪，请检查 Pi 安装和配置。当前仅启动管理服务。');
  }
  if(selection && (!piTargetFor(selection,'main').ready || !piTargetFor(selection,'interest').ready)){
    await pi?.close();
    pi=undefined;
  }
}else{
  // Compatibility for hosts explicitly launched with the old provider flags.
  const configured=Object.values(limits).every(({provider:p})=>(p==='deepseek'||p==='openai') && enabled[p] &&
    (p==='deepseek'?process.env.DEEPSEEK_API_KEY:process.env.OPENAI_API_KEY)?.trim());
  if((values['qq-images'] || values['qq-search']) && !enabled.deepseek)
    throw new Error('--qq-images and --qq-search require --enable-deepseek or --pi.');
  if(configured)pi=new PiProvider(enabled,imageRoot);
}
const profile=values.pi?'pi':values.profile;
const routes=structuredClone(limits);
function applyRoutes(){
  // Pi owns the model selection. Keep only per-task token budgets from Pot.
  for(const role of Object.keys(routes) as (keyof typeof routes)[]){
    const target=selection && piTargetFor(selection,role);
    routes[role].provider=target?.provider??'pi';
    routes[role].model=target?.model??'unconfigured';
    routes[role].reasoning=target?.reasoning??'none';
  }
  config.profiles[profile]=routes;
}
if (values.pi) applyRoutes();
const legacyDeepseek = !values.pi && enabled.deepseek && !!process.env.DEEPSEEK_API_KEY?.trim();
const resolveModels = () => selection && Object.fromEntries(agentRole.options.map(role=>[role,piTargetFor(selection!,role)]));
let activeModels = resolveModels();
const search = values['qq-search'] && pi && legacyDeepseek ? new WebLookup(pi) : undefined;
// Only the Pi subprocess needs provider credentials.
delete process.env.DEEPSEEK_API_KEY;
delete process.env.OPENAI_API_KEY;
const piProviders = () => Object.fromEntries(Object.values(activeModels??{}).filter(m=>m.ready).map(m=>[m.provider,pi]));
const providers = values.pi ? piProviders() : {deepseek:pi,openai:pi};
const settingsFile = resolve(values.settings ?? root + 'admin.local.json');
const settingsDir = dirname(settingsFile);
const memoryRoot = resolve(settingsDir, basename(settingsDir) === 'config' ? '..' : '.', 'memory');
const contexts = new ModelContexts(resolve(memoryRoot, 'model-context'), config.profileRefresh.retentionDays);
const router = new ModelRouter(config,profile,providers,undefined,selection,key=>contexts.session(key));
const webAgent = values['qq-search'] && pi ? new WebAgent(scope=>router.researchTools(scope)) : undefined;
// Static repeats compare originals even when the selected Pi models are text-only.
// Previously downloaded originals still expire while vision or Pi is offline.
const managedCache = (imageRoot && pi) || existsSync(cacheFolder)
  ? new ImageCache(cacheFolder, config.imageCache, router) : undefined;
const cache = imageRoot && pi ? managedCache : undefined;
const drawings = {...comfyProviders(root+'comfyui.json'),codex:router.drawingProvider()};
const manager = new Controller({
  config,
  configFile: root + 'harness.json',
  file: settingsFile,
  models: router,
  allowSend: values['onebot-send'],
  initialUrl: JSON.parse(readFileSync(root + 'onebot.json', 'utf8')).url,
  privateOnly: values['qq-private-send'],
  images: cache,
  voice: localVoice(root + 'voice.local.json'),
  perPeer: true,
  web: search,
  draw: drawings,
  contexts,
  webAgent,
  personalityRuntime: {
    configFile: root + 'harness.json',
    canRestart,
    restart() {
      if (!canRestart()) return;
      restarting = true;
      void restartProcess();
    },
  },
});
if (pi) pi.onHealth = (connected, next) => {
  if (next && pi) {
    selection = next;
    applyRoutes();
    activeModels = resolveModels();
    router.refreshPi(next, piProviders());
    drawings.codex = router.drawingProvider();
  }
  manager.bridgeStatus(connected, search);
};

const assets = new Map<string, { mime: string; content: Buffer }>();
for (const [filename, mime] of [
  ['index.html', 'text/html'], ['pot.svg', 'image/svg+xml'], ['landscape.svg','image/svg+xml'],
  ...['app','workspace','components'].map(name => [name + '.css', 'text/css'] as const),
  ...['app', 'dom', 'client', 'connection', 'drawings', 'members', 'messages', 'panels', 'pi-login', 'schedules', 'usage',
    'navigation', 'dashboard', 'interest', 'reboot', 'archive']
    .map(name => [name + '.js', 'text/javascript'] as const),
] as const) {
  assets.set(filename === 'index.html' ? '/' : '/' + filename, {
    mime, content: readFileSync(new URL('./web/' + filename, import.meta.url)),
  });
}

let authority = '';
let restarting = false;
let stopping = false;
function canRestart(){
  return !!process.execve && !['win32','os400'].includes(process.platform) && !stopping && !restarting;
}
async function restartProcess(){
  const execve=process.execve;
  if(stopping || !execve)return;
  const args=process.argv.slice(1);
  if(port===0)args.push('--port',authority.split(':')[1]!);
  try{
    await close();
    if(restarting)execve(process.execPath,[process.execPath,...process.execArgv,...args],launchEnv);
  }catch{
    console.error('Pot 重启失败，请检查构建结果并重新启动。');
    process.exitCode=1;
  }
}
const server = createServer({ requestTimeout: 10000, headersTimeout: 8000 }, async (req, res) => {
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
  const asset = assets.get(path);
  if (asset && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': asset.mime + '; charset=utf-8' });
    return res.end(asset.content);
  }
  if (!path.startsWith('/api/') || req.headers['x-pot'] !== 'admin') return json(403, {});
  if (restarting || stopping) return json(503, {error:'服务正在停止或重启。'});
  if (path === '/api/health' && req.method === 'GET') {
    return json(200, {instanceId,modelReady:router.ready,profile,provider:routes.main.provider,model:routes.main.model,
      piLogin:piSession?.pending,piLoginFailure:piSession?.lastFailure});
  }
  const image = /^\/api\/images\/([a-f0-9]{64})$/.exec(path);
  if (req.method === 'GET' && image) {
    const data = await manager.readImage(image[1]!);
    if (!data) return json(404, { error: '图片已过期或不在当前消息列表中。' });
    res.writeHead(200, { 'Content-Type': data.mimeType, 'Content-Length': data.bytes.length });
    return res.end(data.bytes);
  }
  // Keep the full response for existing API clients. The console only needs
  // per-member data while the sessions page is visible.
  const includeMembers = req.headers['x-pot-view'] !== 'compact';
  const state = () => json(200, { ...manager.snapshot(includeMembers), canRestart: canRestart(), profile,piWeb:!!piSession?.available,provider:routes.main.provider,
    model:routes.main.model,agentModels:activeModels,reverse:'ws://'+authority+'/onebot' });
  if (req.method === 'GET' && path === '/api/state') {
    if (manager.meter.rollDay()) manager.version++;
    if (req.headers['x-pot-version'] === String(manager.version)) { res.writeHead(204); return res.end(); }
    return state();
  }
  if (req.method !== 'POST' || req.headers.origin !== 'http://' + host ||
      req.headers['content-type'] !== 'application/json') return json(403, {});
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 16384) return json(413, { error: '请求过大。' });
      chunks.push(chunk);
    }
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (restarting || stopping) return json(503, {error:'服务正在停止或重启。'});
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
    if (path === '/api/restart') {
      z.strictObject({}).parse(body);
      if(!canRestart())return json(501,{error:'当前系统不支持原进程重启，请在启动终端重新运行。'});
      restarting = true;
      res.setHeader('Connection','close');
      res.once('close',restartProcess);
      return json(202,{restarting:true,instanceId});
    }
    if(path==='/api/group-messages')return json(200,manager.groupMessages(body));
    if(path==='/api/profile-read')return json(200,manager.profileDetail(body));
    await manager.action(path.slice(5), body);
    return state();
  } catch (err) {
    if (err instanceof InputError) return json(400, { error: err.message });
    if (err instanceof SyntaxError || err instanceof z.ZodError) return json(400, { error: '输入格式有误。' });
    return json(500, { error: '后台操作失败，请检查本地配置。' });
  }
});

const inbound = new WebSocketServer({ noServer: true, maxPayload: 131072, perMessageDeflate: false });
server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/onebot' || req.headers.host !== authority || req.headers.origin ||
      String(req.headers['x-client-role']).toLowerCase() !== 'universal' || !manager.accepts(req.headers.authorization)) {
    return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  }
  inbound.handleUpgrade(req, socket, head, ws => manager.attach(ws));
});
server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind local console.');
  authority = '127.0.0.1:' + addr.port;
  manager.restore();
  console.log('Pot http://' + authority + '/');
});
async function close() {
  if(stopping)return;
  stopping=true;
  server.close();
  server.closeAllConnections();
  await Promise.all([manager.shutdown(),piSession?.close()]);
  managedCache?.close();
  await pi?.close();
}
function stop() {
  restarting=false;
  void close();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
