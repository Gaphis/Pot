import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, existsSync, cpSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { WebSocket, WebSocketServer } = createRequire(root + 'bin/package.json')('ws');
const fakeEnv = {
  ...process.env, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', NODE_USE_ENV_PROXY: '1', NO_PROXY: '', no_proxy: '',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1',
  http_proxy: 'http://127.0.0.1:1', https_proxy: 'http://127.0.0.1:1', all_proxy: 'http://127.0.0.1:1',
};
const prefs = { mode: 'forward', url: 'ws://127.0.0.1:6700/', groups: ['22'], friends: [], token: 'demo-access' };

async function instance(t, extra = [], fixture = false, terminal = false, options = {}) {
  // Put the sandbox below bin so Node can resolve the locked dependencies
  // without a junction (Windows cannot create a junction to a UNC path).
  const cwd = mkdtempSync(root + 'bin/admin-test-');
  for (const path of ['start.sh','bin/admin', 'bin/shared', 'bin/network', 'bin/plugin', 'bin/bridge/protocol.js', 'bin/bridge/image-file.js',
    'bin/package.json', 'bin/harness', 'config/harness.defaults.json']) {
    cpSync(root + path, cwd + '/' + path, { recursive: true });
  }
  writeFileSync(cwd + '/config/qq-network.json', '{"proxy":"direct"}');
  if (fixture) {
    // These transport tests wait for individual deliveries, independent of the collection clock.
    const defaults = JSON.parse(readFileSync(cwd + '/config/harness.defaults.json','utf8'));
    writeFileSync(cwd + '/config/harness.json', JSON.stringify({...defaults, directWindowMs:25}));
  }
  if (fixture === 'supervisor') {
    writeFileSync(cwd + '/local-bridge.mjs', [
      "import {createInterface} from 'node:readline';",
      "import {writeFileSync,appendFileSync,existsSync} from 'node:fs';",
      "writeFileSync('runtime.pid',String(process.ppid));",
      "writeFileSync('bridge.pid',String(process.pid));",
      "for await(const line of createInterface({input:process.stdin})){",
      " const {id,method,params}=JSON.parse(line);",
      " let result=method==='selection'?{provider:'openai-codex',model:'fixture',ready:true,images:false,search:false,reasoning:'none'}:[];",
      " if(method==='complete'){",
      "   const data=JSON.parse(params.messages[0].content);",
      "   if(params.role==='main' && existsSync('hold-main')){",
      "     writeFileSync('working','1');",
      "     while(existsSync('hold-main'))await new Promise(r=>setTimeout(r,10));",
      "   }",
      "   if(params.role==='mention')await new Promise(resolve=>setTimeout(resolve,60));",
      "   appendFileSync('fixture-requests',JSON.stringify({role:params.role,id:params.sessionId,rows:data.messages?.length})+'\\n');",
      "   result={stopReason:'stop',text:JSON.stringify(params.role==='interest'?{reply:true,needRag:false,context:{mention:true}}:params.role==='mention'?{summary:'',sourceIds:[]}:{text:'fixture reply'})};",
      "   if(params.role==='personality')result.text=JSON.stringify({mode:'replace'});",
      " }",
      " console.log(JSON.stringify({id,result}));",
      "}",
    ].join('\n'));
  }
  options.prepare?.(cwd);
  const command=terminal && process.platform==='win32'
    ? [process.execPath,'bin/admin/host.js','--pi','--onebot-send','--qq-images','--qq-search']
    : terminal==='sh'?['sh',cwd+'/start.sh']:terminal?[cwd+'/start.sh']:[process.execPath,'bin/admin/server.js'];
  const proc = spawn(command[0], [...command.slice(1), '--port', '0', ...extra], {
    cwd, env: fixture==='supervisor' ? {...fakeEnv,POT_PI_BRIDGE:cwd+'/local-bridge.mjs'}
      : terminal ? {...fakeEnv,POT_PI_BRIDGE:root+'bin/bridge/bridge.js',PI_OFFLINE:'1',
      PI_CODING_AGENT_DIR:cwd+'/pi-agent',DEEPSEEK_API_KEY:fixture==='key'?'offline-fixture':''}
      : fixture ? { ...fakeEnv, POT_PI_BRIDGE: root + 'bin/bridge/bridge.js',
      NODE_OPTIONS: '--import=' + new URL('./offline-http.mjs', import.meta.url).href,
      NODE_USE_ENV_PROXY: '0' } : fakeEnv, timeout: options.timeout ?? 15000,
  });
  const closed = once(proc, 'close');
  t.after(async () => {
    proc.kill();
    await closed;
    rmSync(cwd, { recursive: true, force: true });
  });
  const url = await Promise.race([once(proc.stdout, 'data').then(([chunk]) => chunk.toString().trim().split(' ')[1]),
    closed.then(() => { throw new Error('Admin did not start'); })]);
  const origin = new URL(url).origin;
  const raw = (name, data, override = {}) => fetch(origin + '/api/' + name, {
    method: data ? 'POST' : 'GET',
    headers: { 'X-Pot': 'admin', Origin: origin, 'Content-Type': 'application/json', ...override },
    body: data ? JSON.stringify(data) : undefined,
  });
  async function api(name = 'state', data) {
    const response = await raw(name, data);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.doesNotMatch(body, /demo-access/);
    return JSON.parse(body);
  }
  async function until(check) {
    for (let n = 0; n < 120; n++) {
      const state = await api();
      if (check(state)) return state;
      await delay(15);
    }
    assert.fail('Timed out waiting for state');
  }
  return { cwd, url, raw, api, until, proc };
}

async function newInstance(api,previous) {
  for(let n=0;n<175;n++){
    await delay(40);
    const state=await api('health').catch(()=>undefined);
    if(state?.instanceId && state.instanceId!==previous)return state;
  }
  assert.fail('No replacement worker became ready on the original control port');
}

test('runtime cleanup is shared by concurrent callers and releases earlier resources after a failure',async()=>{
  const {CleanupStack}=await import('../../bin/admin/runtime/cleanup.js');
  const stack=new CleanupStack(),released=[];
  stack.defer(()=>{released.push('pi');});
  stack.defer(()=>{released.push('cache');throw new Error('test');});
  stack.defer(async()=>{await Promise.resolve();released.push('manager');});
  const pending=stack.close();
  assert.equal(stack.close(),pending);
  await assert.rejects(pending,AggregateError);
  assert.deepEqual(released,['manager','cache','pi']);
  assert.throws(()=>stack.defer(()=>{}));
});

test('admin state and health follow Pi worker loss and recovery without restarting the server',async t=>{
  const {cwd,api,raw,until}=await instance(t,['--pi','--onebot-send'],'supervisor');
  const initial=await api();
  const pid=()=>Number(readFileSync(cwd+'/bridge.pid','utf8'));
  const old=pid();
  assert.equal(initial.modelReady,true);
  assert.ok(old > 1);
  process.kill(old,'SIGKILL');
  const paused=await until(s=>!s.modelReady);
  assert.equal(paused.allowSend,false);
  assert.notEqual(paused.version,initial.version);
  assert.equal((await api('health')).modelReady,false);
  assert.notEqual((await raw('state',undefined,{'X-Pot-Version':String(initial.version)})).status,204);
  const restored=await until(s=>s.modelReady);
  assert.notEqual(pid(),old);
  assert.equal(restored.instanceId,initial.instanceId);
  assert.equal(restored.allowSend,true);
  assert.equal(restored.sending,false);
  assert.equal((await api('health')).modelReady,true);
});

test('a full admin restart restores separate Codex IDs and prefixes before the next message',
  async t=>{
    const {cwd,api,raw,until}=await instance(t,['--pi','--onebot-send'],'supervisor');
    const server=new WebSocketServer({host:'127.0.0.1',port:0});
    await once(server,'listening');
    t.after(()=>{for(const ws of server.clients)ws.terminate();server.close();});
    const calls=[];
    server.on('connection',ws=>login(ws,calls));
    async function turn(id) {
      const connection=once(server,'connection');
      await api('connect',{...prefs,url:'ws://127.0.0.1:'+server.address().port+'/'});
      const [socket]=await connection;
      await until(s=>s.phase==='online');
      await api('send-mode',{enabled:true});
      socket.send(event(id));
      return until(s=>s.counts.sent===1);
    }
    const first=await turn(31);
    assert.equal(first.gateContexts[0].restored,0);
    const response=await raw('restart',{});
    assert.equal(response.status,202);
    const {instanceId}=await response.json();
    await newInstance(api,instanceId);
    const second=await turn(32);
    assert.equal(second.gateContexts[0].restored,2);
    assert.equal(second.mainContexts[0].restored,2);
    assert.equal(second.mentionContexts[0].restored,2);
    assert.equal(second.mentionContextTokens,256000);
    const requests=readFileSync(cwd+'/fixture-requests','utf8').trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(requests.map(x=>x.role),['interest','main','interest','mention','main']);
    assert.deepEqual(requests.map(x=>x.rows),[1,1,3,3,3]);
    assert.ok(requests[0].id && requests[1].id && requests[0].id!==requests[1].id);
    assert.equal(requests[0].id,requests[2].id);
    assert.equal(requests[1].id,requests[4].id);
    assert.equal(new Set(requests.map(x=>x.id)).size,3);
    assert.equal(calls.filter(c=>c.action==='send_group_msg').length,2);
    await api('disconnect',{});
  });

test('duplicate startup reuses a live console without building, restarting or spawning another bot',async t=>{
  const {cwd,url,api}=await instance(t);
  const port=new URL(url).port;
  const before=await api('health');
  const commands=[[process.execPath,'bin/admin/server.js','--port',port],
    [process.execPath,'bin/admin/host.js','--port',port]];
  cpSync(root+'src/admin/launch.ts',cwd+'/src/admin/launch.ts');
  writeFileSync(cwd+'/src/build.mjs',"throw new Error('Duplicate launch reached the build');");
  if (process.platform!=='win32') commands.push(['sh',cwd+'/start.sh','--port='+port]);
  else commands.push([process.execPath,'src/admin/launch.ts','--port='+port]);
  for (const [cmd,...args] of commands) {
    const output=execFileSync(cmd,args,{cwd,env:fakeEnv,encoding:'utf8',timeout:5000});
    assert.match(output,/管理台已在运行/);
    assert.ok(output.includes(url));
    const cli=process.platform==='win32' ? 'node bin/admin/restart.js' : './start.sh restart';
    assert.ok(output.includes(cli+' --port '+port));
    const after=await api('health');
    assert.equal(after.runtime.controlId,before.runtime.controlId);
    assert.equal(after.instanceId,before.instanceId);
  }
  assert.equal(execFileSync(process.execPath,['src/admin/launch.ts','--port','0'],
    {cwd,env:fakeEnv,encoding:'utf8',timeout:5000}),'');
});

test('a foreign listener gets only a bounded local health check and a clean port conflict message',async t=>{
  const seen=[];
  const foreign=createServer((req,res)=>{
    seen.push([req.method,req.url,req.headers.authorization]);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end('{"instanceId":"fake","modelReady":true,"runtime":{"phase":"ready"}}');
  });
  foreign.listen(0,'127.0.0.1');
  await once(foreign,'listening');
  t.after(()=>foreign.close());
  const port=String(foreign.address().port);
  for(const entry of ['src/admin/launch.ts','bin/admin/server.js']) {
    const child=spawn(process.execPath,[entry,'--port',port],{cwd:root,env:fakeEnv,timeout:5000});
    let out='',err='';
    child.stdout.on('data',chunk=>{out+=chunk;});
    child.stderr.on('data',chunk=>{err+=chunk;});
    const [code]=await once(child,'close');
    assert.equal(code,1,err);
    assert.equal(out,'');
    assert.ok(err.includes('127.0.0.1:'+port));
    assert.match(err,/已被占用.*--port/);
    assert.doesNotMatch(err,/Unhandled|node:events|EADDRINUSE|管理台已在运行/);
  }
  assert.deepEqual(seen,Array(2).fill(['GET','/api/health',undefined]));
});

test('restart requires same-origin admin POST, reloads Worker code and preserves terminal and port',
  async t=>{
  const {cwd,raw,api,proc}=await instance(t,[],false,'sh');
  const before=await api('health');
  assert.equal(before.modelReady,false);
  assert.equal((await raw('restart')).status,403);
  assert.equal((await raw('restart',{}, {'X-Pot':''})).status,403);
  assert.equal((await raw('restart',{}, {Origin:'https://example.org'})).status,403);
  assert.equal((await raw('restart',{}, {'Content-Type':'text/plain'})).status,403);
  assert.equal((await raw('restart',{args:['--port','12']})).status,400);
  assert.equal((await api('health')).instanceId,before.instanceId);
  const page=cwd+'/bin/admin/web/index.html';
  writeFileSync(page,readFileSync(page,'utf8')+'<!-- new-site-build -->');
  const file=cwd+'/bin/admin/runtime/worker.js';
  writeFileSync(file,readFileSync(file,'utf8')+"\nimport {writeFileSync as mark} from 'node:fs'; mark('reloaded',String(process.pid));\n");
  const res=await raw('restart',{});
  assert.equal(res.status,202);
  assert.deepEqual(await res.json(),{restarting:true,instanceId:before.instanceId});
  const after=await newInstance(api,before.instanceId);
  const runtimePid=Number(readFileSync(cwd+'/reloaded','utf8'));
  assert.ok(runtimePid>1);
  assert.notEqual(runtimePid,proc.pid);
  assert.equal(before.runtime.controlId,after.runtime.controlId);
  assert.equal(after.runtime.phase,'ready');
  const address=(await api()).reverse.replace('ws://','http://').replace('/onebot','/');
  assert.match(await (await fetch(address)).text(),/new-site-build/);
  assert.equal(after.modelReady,false);
  assert.equal(proc.exitCode,null);
  assert.equal((await api()).proxy,'direct');
});

test('restart client runs outside the launch terminal and retains the running Pi environment',
  async t=>{
  const {cwd,api,url,proc}=await instance(t,[],'key',true);
  const before=await api('health');
  assert.equal(before.modelReady,true);
  const [command,...args]=process.platform==='win32' ? [process.execPath,cwd+'/bin/admin/restart.js'] : [cwd+'/start.sh','restart'];
  const message=execFileSync(command,[...args,'--port',new URL(url).port],
    {cwd:root,env:fakeEnv,encoding:'utf8',timeout:8000});
  assert.match(message,/已重启/);
  const after=await api('health');
  assert.notEqual(after.instanceId,before.instanceId);
  assert.equal(after.modelReady,true);
  assert.equal((await api()).allowSend,true);
  assert.equal(proc.exitCode,null);
});

test('the hosted CLI upgrades a changed control in place while browser and direct clients stay worker-only',
  async t=>{
  const terminal=process.platform==='win32' ? true : 'sh';
  const {cwd,api,url,raw,proc}=await instance(t,[],false,terminal);
  const before=await api('health');
  const file=cwd+'/bin/admin/server.js';
  writeFileSync(file,readFileSync(file,'utf8')+'\n// hosted full-restart fixture\n');
  const browser=await raw('restart',{});
  assert.equal(browser.status,409);
  assert.equal((await browser.json()).code,'CONTROL_RESTART_REQUIRED');
  assert.throws(()=>execFileSync(process.execPath,[cwd+'/bin/admin/restart.js','--port',new URL(url).port],
    {cwd,env:fakeEnv,encoding:'utf8',stdio:'pipe',timeout:4000}),
    error=>error.status===1 && /完整重启/.test(error.stderr));
  const asset=cwd+'/bin/admin/web/app.js';
  const source=readFileSync(asset,'utf8');
  rmSync(asset);
  const incomplete=await raw('restart',{}, {'X-Pot-Full-Restart':'cli'});
  assert.equal(incomplete.status,409);
  assert.equal((await incomplete.json()).code,'CONTROL_BUILD_INVALID');
  assert.equal((await api('health')).runtime.controlId,before.runtime.controlId);
  writeFileSync(asset,source);
  const worker=cwd+'/bin/admin/runtime/worker.js';
  const workerSource=readFileSync(worker,'utf8');
  rmSync(worker);
  const missingWorker=await raw('restart',{}, {'X-Pot-Full-Restart':'cli'});
  assert.equal(missingWorker.status,409);
  assert.equal((await missingWorker.json()).code,'CONTROL_BUILD_INVALID');
  writeFileSync(worker,workerSource);
  const validControl=readFileSync(file,'utf8');
  writeFileSync(file,validControl+'\nthis is not valid JavaScript !!!\n');
  const invalidControl=await raw('restart',{}, {'X-Pot-Full-Restart':'cli'});
  assert.equal(invalidControl.status,409);
  assert.equal((await invalidControl.json()).code,'CONTROL_BUILD_INVALID');
  assert.equal((await api('health')).runtime.controlId,before.runtime.controlId);
  writeFileSync(file,validControl);
  const [command,...args]=process.platform==='win32'
    ? [process.execPath,cwd+'/bin/admin/restart.js','--allow-full'] : [cwd+'/start.sh','restart'];
  const output=execFileSync(command,[...args,'--port',new URL(url).port],
    {cwd,env:fakeEnv,encoding:'utf8',timeout:12000});
  assert.match(output,/已完整重启/);
  let after;
  for(let i=0;i<20 && !after;i++) {
    try {after=await api('health');} catch {await delay(25);}
  }
  assert.ok(after);
  assert.notEqual(after.runtime.controlId,before.runtime.controlId);
  assert.notEqual(after.instanceId,before.instanceId);
  assert.equal(after.runtime.requiresFullRestart,false);
  assert.equal(proc.exitCode,null);
  let state;
  for(let i=0;i<20 && !state;i++) {
    try {state=await api();} catch {await delay(25);}
  }
  assert.equal(new URL(state.reverse).port,new URL(url).port);
});

test('Host never replaces a control that was killed before confirming a complete shutdown',async t=>{
  const cwd=mkdtempSync(root+'bin/host-test-');
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  cpSync(root+'bin/admin/host.js',cwd+'/host.js');
  writeFileSync(cwd+'/server.js',[
    "import {appendFileSync,writeFileSync} from 'node:fs';",
    "appendFileSync('starts','1'); writeFileSync('control.pid',String(process.pid));",
    "process.send({type:'control-listening',port:45678});",
    "setTimeout(()=>process.send({type:'replace-control'}),10);",
    "process.on('message',()=>{}); setInterval(()=>{},1000);",
  ].join('\n'));
  const host=spawn(process.execPath,[cwd+'/host.js','--port','0'],{cwd,env:fakeEnv});
  const closed=once(host,'close');
  t.after(()=>host.kill('SIGKILL'));
  for(let i=0;i<100 && !existsSync(cwd+'/control.pid');i++)await delay(10);
  const control=Number(readFileSync(cwd+'/control.pid','utf8'));
  await delay(30);
  process.kill(control,'SIGKILL');
  const [code]=await closed;
  assert.notEqual(code,0);
  assert.equal(readFileSync(cwd+'/starts','utf8'),'1');
  assert.throws(()=>process.kill(control,0),{code:'ESRCH'});
});

test('Host never replaces a control that reports an unclean worker shutdown',async t=>{
  const cwd=mkdtempSync(root+'bin/host-failed-stop-test-');
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  cpSync(root+'bin/admin/host.js',cwd+'/host.js');
  writeFileSync(cwd+'/server.js',[
    "import {appendFileSync} from 'node:fs'; appendFileSync('starts','1');",
    "process.send({type:'control-listening',port:45678});",
    "setTimeout(()=>process.send({type:'replace-control'}),10);",
    "process.on('message',message=>{if(message.type==='shutdown-control'){",
    " process.send({type:'control-stopped',ok:false},()=>process.exit(1));",
    "}}); setInterval(()=>{},1000);",
  ].join('\n'));
  const host=spawn(process.execPath,[cwd+'/host.js','--port','0'],{cwd,env:fakeEnv});
  const [code]=await once(host,'close');
  assert.notEqual(code,0);
  assert.equal(readFileSync(cwd+'/starts','utf8'),'1');
});

test('Host preserves a clean initial control exit code',async t=>{
  const cwd=mkdtempSync(root+'bin/host-clean-test-');
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  cpSync(root+'bin/admin/host.js',cwd+'/host.js');
  writeFileSync(cwd+'/server.js','process.exit(0);\n');
  const host=spawn(process.execPath,[cwd+'/host.js'],{cwd,env:fakeEnv});
  assert.equal((await once(host,'close'))[0],0);
});

test('stopping the Host closes both the control and worker without relaunching them',async t=>{
  const terminal=process.platform==='win32' ? true : 'sh';
  const {cwd,proc}=await instance(t,['--pi','--onebot-send'],'supervisor',terminal,{
    prepare(dir){
      const file=dir+'/bin/admin/server.js';
      writeFileSync(file,"import {writeFileSync as markControl} from 'node:fs'; markControl('control.pid',String(process.pid));\n"+
        readFileSync(file,'utf8'));
    },
  });
  const control=Number(readFileSync(cwd+'/control.pid','utf8'));
  const worker=Number(readFileSync(cwd+'/runtime.pid','utf8'));
  assert.ok(control>1 && worker>1 && control!==worker && control!==proc.pid);
  const closed=once(proc,'close');
  proc.kill('SIGTERM');
  const [code]=await closed;
  // Windows process.kill terminates the Host directly. Its Control must still
  // notice the broken parent IPC and close the Worker without becoming orphaned.
  assert.equal(code,process.platform==='win32' ? null : 0);
  for(let i=0;i<100;i++) {
    if([control,worker].every(pid=>{try{process.kill(pid,0);return false;}catch(error){return error.code==='ESRCH';}}))break;
    await delay(20);
  }
  for(const pid of [control,worker]) assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});

test('Pi owns model selection and OAuth, and a restart picks up login, model selection and logout',
  async t=>{
  const {cwd,raw,api}=await instance(t,[],false,true);
  const profile=cwd+'/pi-agent/';
  assert.equal((await api('health')).modelReady,false);
  const restart=async()=>{
    const accepted=await raw('restart',{});
    assert.equal(accepted.status,202);
    return newInstance(api,(await accepted.json()).instanceId);
  };
  writeFileSync(profile+'settings.json',JSON.stringify({
    defaultProvider:'openai-codex',defaultModel:'gpt-6.1-terra',defaultThinkingLevel:'low',
  }));
  const credentials={'openai-codex':{type:'oauth',access:'offline-token',refresh:'offline-refresh',expires:Date.now()+3600000}};
  writeFileSync(profile+'auth.json',JSON.stringify(credentials));
  const active=await restart();
  assert.equal(active.profile,'pi');
  assert.equal(active.provider,'openai-codex');
  assert.equal(active.model,'gpt-6.1-terra');
  assert.equal(active.modelReady,true);
  const state=await api();
  assert.equal(state.allowSend,true);
  assert.ok(state.images);
  assert.equal(state.webSearch,undefined);
  assert.doesNotMatch(JSON.stringify([active,state]),/offline-token|offline-refresh/);
  assert.equal((await raw('pi-auth',{apiKey:'do-not-accept'})).status,400);
  assert.deepEqual(JSON.parse(readFileSync(profile+'auth.json','utf8')),credentials);
  writeFileSync(profile+'auth.json','{}');
  const loggedOut=await restart();
  assert.equal(loggedOut.modelReady,false);
  assert.equal(loggedOut.provider,'openai-codex');
  assert.equal((await api()).allowSend,false);
});

function login(ws, out, online = true, userId = 88) {
  ws.on('message', data => {
    const f = JSON.parse(data);
    out.push(f);
    const result = f.action === 'get_login_info' ? { user_id: userId, nickname: '测试号' } : { online };
    ws.send(JSON.stringify({ echo: f.echo, status: 'ok', retcode: 0, data: result }));
  });
}
function event(id, patch = {}) {
  return JSON.stringify({ post_type: 'message', message_type: 'group', time: 123456, self_id: 88, user_id: 11,
    group_id: 22, message_id: id, message: [{ type: 'at', data: { qq: '88' } }, { type: 'text', data: { text: '测试' } }], ...patch });
}

test('local console enforces origin, validates allowlists and exposes only live sessions', async t => {
  const { cwd, url, api, raw } = await instance(t);
  assert.match(await (await fetch(url)).text(), /OneBot 控制台/);
  assert.equal((await raw('state', null, { 'X-Pot': '' })).status, 403);
  assert.equal((await raw('save', prefs, { Origin: 'http://example.org' })).status, 403);
  assert.equal((await raw('save', { ...prefs, url: 'wss://remote.invalid/' })).status, 400);
  assert.equal((await raw('save', { ...prefs, groups: ['-1'] })).status, 400);
  await api('save', prefs);
  assert.doesNotMatch(readFileSync(cwd + '/config/admin.local.json','utf8'), /token|demo-access/);
  const s = await api();
  assert.equal(s.usage.session.calls, 0);
  assert.deepEqual(s.drawings.endpoints, []);
  assert.deepEqual(s.drawings.memory,{releasing:false});
  assert.equal((await raw('comfy-release',{mode:'interrupt'})).status,400);
  assert.equal((await raw('comfy-release',{mode:'all',url:'http://example.org'})).status,400);
  assert.equal(s.drawings.codex,false);
  assert.equal(s.usage.session.totalTokens, 0);
  assert.equal(s.usage.session.hitRate, null);
  assert.equal(s.modelReady, false);
  assert.deepEqual(s.aggregation, {windowMs:15000,maxBatch:20,maxWaitMs:15000,directWindowMs:3000,maxDirectWaitMs:9000});
  assert.deepEqual(Object.keys(s.entries), ['live','log']);
  assert.equal((await raw('simulate', { kind: 'mention', text: 'Pot' })).status, 400);
  assert.equal((await raw('clear', { channel:'test' })).status, 400);
  assert.doesNotMatch(await (await fetch(url)).text(), /Mock|本地模拟|composer|预览/);
  assert.equal((await raw('send-mode', { enabled: true })).status, 400);
});

test('forward OneBot probes identity and online status, filters and receives without a key or billable calls', async t => {
  const { api, raw, until } = await instance(t, ['--onebot-send','--enable-deepseek']);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => server.close());
  const calls = [];
  const connect = once(server, 'connection');
  server.on('connection', ws => login(ws, calls));
  await api('connect', { ...prefs, url: 'ws://127.0.0.1:' + server.address().port + '/' });
  const [ws, req] = await connect;
  assert.equal(req.headers.authorization, 'Bearer demo-access');
  const state = await until(s => s.phase === 'online');
  assert.equal(state.identity.id, '88');
  ws.send(event(1, { group_id: 33 }));
  ws.send(event(2, { user_id: 88 }));
  ws.send(event(3));
  ws.send(event(3));
  const idle = await until(s => s.counts.received === 1);
  assert.deepEqual(idle.counts, { received: 1, replies: 0, sent: 0 });
  assert.equal(idle.usage.session.calls, 0);
  assert.equal(idle.allowSend, false);
  assert.equal(idle.archiveGroups.length,1);
  const group=idle.archiveGroups[0].key;
  assert.match(group,/^[0-9a-f]{64}$/);
  assert.deepEqual((await api('group-messages',{group,query:'测试'})).items.map(r=>r.text),['测试']);
  assert.equal((await raw('group-messages',{group:'0'.repeat(64)})).status,400);
  assert.equal((await raw('group-messages',{group},{Origin:'https://invalid.example'})).status,403);
  assert.equal((await raw('send-mode', { enabled: true })).status, 400);
  assert.deepEqual(calls.map(c => c.action).sort(), ['get_login_info', 'get_status']);
  ws.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: false } }));
  assert.match((await until(s => s.phase === 'retrying')).detail, /已离线/);
  assert.equal((await raw('group-messages',{group})).status,400);
  const [again, request] = await once(server,'connection');
  assert.equal(request.headers.authorization,'Bearer demo-access');
  await until(s => s.phase === 'online');
  again.send(event(3));
  again.send(event(4));
  assert.equal((await until(s=>s.counts.received>=2)).counts.received,2);
  assert.equal((await api('group-messages',{group})).items.length,2);
  await api('disconnect',{});
  assert.equal((await raw('group-messages',{group})).status,400);
});

test('admin usage includes interest and main through the SDK with simulated DeepSeek cache hits', async t => {
  const { api, cwd, until } = await instance(t, ['--onebot-send','--profile', 'deepseek', '--enable-deepseek'], true);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => server.close());
  const connect = once(server, 'connection');
  server.on('connection', ws => login(ws, []));
  await api('connect', { ...prefs, url: 'ws://127.0.0.1:' + server.address().port + '/' });
  const [ws] = await connect;
  await until(s => s.phase === 'online');
  ws.send(event(20,{message:[{type:'text', data:{text:'receive-only'}}]}));
  const passive = await until(s => s.counts.received === 1);
  assert.equal(passive.usage.session.calls, 0);
  assert.equal(passive.modelReady, true);
  await api('send-mode', { enabled: true });
  ws.send(event(20));
  ws.send(event(21));
  const { usage, counts, entries } = await until(s => s.counts.sent === 1);
  assert.deepEqual(counts,{ received:2,replies:1,sent:1 });
  assert.equal(entries.live.at(-1).text,'PI 测试');
  assert.equal(usage.session.calls, 2);
  assert.equal(usage.session.uncached, 4);
  assert.equal(usage.session.cacheRead, 12);
  assert.equal(usage.session.hitRate, 0.75);
  assert.equal(usage.session.output, 2);
  assert.equal(usage.session.totalTokens, 18);
  assert.deepEqual(usage.today.rows.map(r => r.role), ['interest', 'main']);
  assert.equal(usage.recent[0].model, 'deepseek-flash');
  assert.equal(usage.recent[0].role, 'main');
  assert.equal((await api('clear', { channel:'log' })).usage.all.totalTokens, 18);
  ws.send(event(22,{message:[{type:'text',data:{text:'stop batch'}}]}));
  await until(s => s.counts.received === 3);
  await api('send-mode', { enabled:false });
  assert.equal((await api('send-mode', { enabled:true })).usage.session.calls, 2);
  await api('disconnect',{});
  const log = readFileSync(cwd + '/config/token-usage.local.json', 'utf8');
  assert.equal(JSON.parse(log).all.reduce((total,item)=>total+item.calls,0),2);
  assert.doesNotMatch(log, /测试|demo-access|offline-fixture|groupId|userId|recent|content/);
  ws.close();
});

test('reverse Universal requires a token, confirms identity, disarms on disconnect', async t => {
  const { api, raw, until } = await instance(t, ['--onebot-send','--enable-deepseek'], true);
  const body = { ...prefs, mode: 'reverse' };
  assert.equal((await raw('connect', { ...body, token: '' })).status, 400);
  const { reverse } = await api('connect', body);
  const connect = token => new WebSocket(reverse, { headers: {
    'X-Client-Role': 'Universal', 'X-Self-ID': '88', Authorization: 'Bearer ' + token,
  } });
  const denied = connect('wrong');
  const [error] = await once(denied, 'error');
  assert.match(error.message, /403/);
  const ws = connect(prefs.token);
  const calls = [];
  login(ws, calls);
  await until(s => s.phase === 'online');
  await api('send-mode', { enabled: true });
  ws.send(event(4));
  await until(s => s.counts.sent === 1);
  assert.equal(calls.at(-1).action, 'send_group_msg');
  assert.equal(calls.at(-1).params.group_id, 22);
  ws.close();
  assert.equal((await until(s=>s.phase==='waiting')).sending,false);
  const resumed = connect(prefs.token);
  login(resumed, calls);
  assert.equal((await until(s=>s.phase==='online')).sending,true);
  resumed.send(event(4));
  resumed.send(event(5));
  assert.equal((await until(s=>s.counts.sent>=2)).counts.received,2);
  resumed.close();
  await until(s=>s.phase==='waiting');
  const wrongUser = connect(prefs.token);
  login(wrongUser, [], true, 99);
  const stopped = await until(s=>s.phase==='error');
  assert.match(stopped.detail,/账号已变更/);
  assert.equal(stopped.sending,false);
  assert.equal((await api('disconnect', {})).sending, false);
  await api('connect', body);
  login(connect(prefs.token), [], false);
  await until(s => s.phase === 'waiting' && s.detail.includes('未上线'));
  const again = connect(prefs.token);
  login(again, []);
  assert.equal((await until(s=>s.phase==='online')).sending,false);
  await api('disconnect',{});
});

test('QQ network policy overrides inherited proxies without changing the host environment', async t => {
  const { cwd, api, raw } = await instance(t);
  const probeEnv = () => JSON.parse(execFileSync(process.execPath, ['bin/network/launch.js', process.execPath, '-e',
    'console.log(JSON.stringify([process.env.HTTP_PROXY,process.env.https_proxy,process.env.ALL_PROXY,process.env.no_proxy,process.env.NODE_USE_ENV_PROXY,process.env.OPENAI_API_KEY]))'],
    { cwd, env: fakeEnv, encoding: 'utf8' }));
  assert.deepEqual(probeEnv(), [null, null, null, '*', '0', null]);
  assert.equal((await api()).proxy, 'direct');
  assert.equal((await raw('network', { proxy: 'ftp://unsupported' })).status, 400);
  const proxyServer = createServer();
  proxyServer.listen(0, '127.0.0.1');
  await once(proxyServer, 'listening');
  t.after(() => proxyServer.close());
  let destination = '';
  proxyServer.on('connect', (req, socket) => {
    destination = req.url;
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  });
  const proxy = 'http://127.0.0.1:' + proxyServer.address().port;
  await api('network', { proxy });
  assert.deepEqual(probeEnv(), [proxy, proxy, proxy, 'localhost,127.0.0.1,::1', '1', null]);
  assert.equal((await raw('probe', {})).status, 400);
  assert.equal(destination, 'api.bot.qq.com:443');
  assert.equal((await api('network', { proxy: 'direct' })).proxy, 'direct');
  assert.equal(fakeEnv.HTTP_PROXY, 'http://127.0.0.1:1');
});

test('a locally authorized personality command publishes Markdown, confirms delivery then actually reboots',
  {timeout:15000},async t=>{
  const {cwd,api,raw,until}=await instance(t,['--pi','--onebot-send'],'supervisor');
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>{for(const ws of server.clients)ws.terminate();server.close();});
  const calls=[];
  server.on('connection',ws=>login(ws,calls));
  const connection=once(server,'connection');
  await api('connect',{...prefs,url:'ws://127.0.0.1:'+server.address().port+'/'});
  const [socket]=await connection;
  await until(s=>s.phase==='online');
  await api('send-mode',{enabled:true});
  const first=await api('health');
  const brief='# Test persona\n\nprivate-fixture-body';
  const command=message=>event(message,{message:[{type:'text',data:{text:'/update personality '+brief}}]});
  socket.send(command(40));
  const denied=await until(s=>s.counts.received===1);
  assert.equal(denied.personality.accounts.length,0);
  assert.equal(denied.counts.replies,0);
  assert.equal(denied.usage.session.calls,0);
  assert.doesNotMatch(JSON.stringify(denied),/private-fixture/);
  const grant={bot:'ob11:88',userId:'11'};
  assert.equal((await raw('personality-grant',grant,{Origin:'http://example.org'})).status,403);
  assert.equal((await raw('personality-grant',{...grant,bot:'qq:88'})).status,400);
  assert.equal((await api('personality-grant',grant)).personality.accounts.length,1);
  socket.send(command(41));
  await newInstance(api,first.instanceId);
  const replies=calls.filter(c=>c.action==='send_group_msg');
  assert.equal(replies.length,2);
  assert.match(replies[0].params.message[1].data.text,/核对/);
  assert.match(replies[1].params.message[1].data.text,/重启/);
  assert.doesNotMatch(JSON.stringify(replies),/private-fixture/);
  const card=JSON.parse(readFileSync(cwd+'/config/persona.local.json','utf8'));
  assert.equal(card.persona,undefined);
  assert.equal(card.participation,undefined);
  assert.equal(readFileSync(cwd+'/config/'+card.ref,'utf8'),brief+'\n');
  const {personality}=await api();
  assert.equal(personality.accounts.length,1);
  assert.equal((await api('personality-revoke',{grant:personality.accounts[0].grant})).personality.accounts.length,0);
});

test('console serves the complete ES module graph without publishing server code', async t => {
  const { url } = await instance(t);
  const home = await (await fetch(url)).text();
  assert.match(home, /<script type="module" src="\/app.js"><\/script>/);
  for (const path of ['app.css', 'workspace.css', 'components.css', 'landscape.svg', 'pot.svg']) {
    const response = await fetch(new URL('/' + path,url));
    assert.equal(response.status, 200, path);
    assert.ok(response.headers.get('content-type').includes(path.endsWith('css') ? 'text/css' : 'image/svg+xml'));
  }
  const visited = new Set();
  const queue = [new URL('/app.js', url)];
  while (queue.length) {
    const asset = queue.pop();
    if (visited.has(asset.href)) continue;
    visited.add(asset.href);
    const res = await fetch(asset);
    assert.equal(res.status, 200, asset.pathname);
    assert.match(res.headers.get('content-type'), /javascript/);
    const code = await res.text();
    for (const [, specifier] of code.matchAll(/\bfrom\s+['"]([^'"]+\.js)['"]/g)) {
      const next = new URL(specifier, asset);
      assert.equal(next.origin, asset.origin);
      queue.push(next);
    }
  }
  assert.ok(visited.size > 1);
  for (const path of ['/server.js', '/runtime/worker.js', '/runtime/bot.js', '/runtime/supervisor.js', '/controller.js', '/session/ingress.js', '/transport/qq.js']) {
    assert.equal((await fetch(new URL(path, url))).status, 403);
  }
});

test('interest settings are validated and persisted without publishing the private config or changing live connection state', async t=>{
  const {cwd,api,raw}=await instance(t);
  const state=await api();
  const config=cwd+'/config/harness.json';
  const before=JSON.parse(readFileSync(config,'utf8'));
  const previous={proactiveInterestThreshold:8,continuationInterestThreshold:5,directInterestThreshold:5,gateOutputRetries:3};
  const next={proactiveInterestThreshold:9,continuationInterestThreshold:3,directInterestThreshold:7,gateOutputRetries:0};
  assert.deepEqual(state.interest,{editable:true,values:previous,defaults:previous,mentionBonus:1});
  const oldId=(await api('health')).instanceId;
  for(const invalid of [
    {...next,proactiveInterestThreshold:11},{...next,continuationInterestThreshold:0},
    {...next,directInterestThreshold:-1},{...next,directInterestThreshold:6.1},
    {...next,gateOutputRetries:-1},{...next,gateOutputRetries:4},{...next,gateOutputRetries:1.5},
    {...next,persona:'not permitted'},{...next,directInterestThreshold:undefined},
  ])assert.equal((await raw('interest-settings',{previous,next:invalid})).status,400);
  assert.equal((await raw('interest-settings',{previous,next},{Origin:'https://invalid.example'})).status,403);
  assert.deepEqual(JSON.parse(readFileSync(config,'utf8')),before);
  const result=await api('interest-settings',{previous,next});
  assert.deepEqual(result.interest.values,next);
  assert.equal(result.phase,state.phase);
  assert.equal((await api('health')).instanceId,oldId);
  assert.deepEqual(JSON.parse(readFileSync(config,'utf8')),{...before,...next});
  assert.equal((await raw('interest-settings',{previous:{...next,gateOutputRetries:3},next})).status,400);
  assert.equal((await raw('interest-settings',{previous,next:previous})).status,400);
  assert.deepEqual((await api()).interest.values,next);
  const external={...before,...next,proactiveInterestThreshold:6};
  writeFileSync(config,JSON.stringify(external));
  assert.equal((await raw('interest-settings',{previous:next,next:previous})).status,400);
  assert.deepEqual(JSON.parse(readFileSync(config,'utf8')),external);
});

test('a connected group can override interest through Web Control without rewriting the global config',async t=>{
  const {cwd,api,raw,until}=await instance(t,['--pi','--onebot-send'],'supervisor');
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>{for(const ws of server.clients)ws.terminate();server.close();});
  server.on('connection',ws=>login(ws,[]));
  await api('connect',{...prefs,url:'ws://127.0.0.1:'+server.address().port+'/'});
  const state=await until(s=>s.phase==='online' && s.archiveGroups?.length);
  const {scope}=state.archiveGroups[0];
  const next={continuationInterestThreshold:2,attentionNote:'留意技术讨论'};
  const config=readFileSync(cwd+'/config/harness.json','utf8');
  const updated=await api('interest-settings',{scope,previous:{},next});
  assert.deepEqual(updated.interest.byGroup[scope],next);
  assert.equal(updated.instanceId,state.instanceId);
  assert.equal(readFileSync(cwd+'/config/harness.json','utf8'),config);
  assert.deepEqual(JSON.parse(readFileSync(cwd+'/config/interest.local.json','utf8')),{byGroup:{[scope]:next}});
  await api('disconnect',{});
  assert.equal((await api()).interest.byGroup,undefined);
  assert.equal((await raw('interest-settings',{scope,previous:next,next:{}})).status,400);
});

test('group mention profile limit saves only the validated request allowance and guards stale or external edits',async t=>{
  const {cwd,api,raw}=await instance(t);
  const file=cwd+'/config/harness.json';
  const read=()=>JSON.parse(readFileSync(file,'utf8'));
  const before=read();
  const previous=before.profileRefresh.mentionDailyRequests;
  for(const next of [-1,1.5,10001,'64',null])
    assert.equal((await raw('profile-limit',{previous,next})).status,400);
  assert.equal((await raw('profile-limit',{previous,next:64,hours:1})).status,400);
  assert.deepEqual(read(),before);
  await api('profile-limit',{previous,next:64});
  const saved=read();
  assert.deepEqual(saved,{...before,profileRefresh:{...before.profileRefresh,mentionDailyRequests:64}});
  assert.equal((await raw('profile-limit',{previous,next:0})).status,400);
  saved.profileRefresh.mentionDailyRequests=3;
  writeFileSync(file,JSON.stringify(saved));
  assert.equal((await raw('profile-limit',{previous:64,next:0})).status,400);
  assert.deepEqual(read(),saved);
});

test('concurrent admin POSTs admit one connection and reject oversized bodies before mutation',async t=>{
  const {api,raw}=await instance(t);
  const connect={...prefs,mode:'reverse'};
  assert.equal((await raw('connect',{...connect,token:'x'.repeat(16384)})).status,413);
  assert.equal((await api()).phase,'idle');
  const results=await Promise.all([raw('connect',connect),raw('connect',connect)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,400]);
  assert.equal((await api()).phase,'waiting');
  assert.equal((await api('disconnect',{})).phase,'idle');
});

test('compact console requests avoid member payloads without changing the full snapshot contract',async t=>{
  const {api,raw}=await instance(t);
  const summary=await (await raw('state',undefined,{'X-Pot-View':'compact'})).json();
  assert.equal('members' in summary,false);
  assert.equal('profileRefresh' in summary,false);
  const full=await api();
  assert.ok(Array.isArray(full.members.rows));
  assert.equal(summary.phase,full.phase);
  const headers={'X-Pot-Version':String(full.version),'X-Pot-View':'compact'};
  assert.equal((await raw('state',undefined,headers)).status,204);
  const reset=await (await raw('state',undefined,{...headers,'X-Pot-Delta':'previous:0'})).json();
  assert.ok(reset.entries && reset.usage);
  await api('clear',{channel:'log'});
  const delta=await (await raw('state',undefined,{...headers,
    'X-Pot-Delta':full.instanceId+':'+full.usageRevision})).json();
  assert.equal(delta.entryDelta.base,full.version);
  assert.deepEqual(delta.entryDelta.log,{keep:0,append:[]});
  assert.equal(delta.entries,undefined);
  assert.equal(delta.usage,undefined);
  assert.equal(delta.usageRevision,full.usageRevision);
});

test('tool settings persist global choices and reject stale changes, fake groups and unconfigured providers',async t=>{
  const {cwd,api,raw}=await instance(t);
  const state=await api();
  const {version,names}=state.toolSettings;
  assert.ok(names.includes('web_research') && names.includes('recall_memory'));
  assert.deepEqual(state.toolSettings.choices,{reply_voice:[],web_research:[],draw:[]});
  const update={version,disabled:['draw'],providers:{}};
  for (const providers of [{reply_voice:'openai-compatible'},{web_research:'searxng'}])
    assert.equal((await raw('tool-settings',{...update,providers})).status,400);
  for(const body of [{...update,group:'a'.repeat(64)},{...update,providers:{draw:'comfyui.invalid'}},
    {...update,providers:{reply_voice:'http://other'}},{...update,disabled:['unknown']}]){
    assert.equal((await raw('tool-settings',body)).status,400);
  }
  const saved=await api('tool-settings',update);
  assert.notEqual(saved.toolSettings.version,version);
  assert.deepEqual(saved.toolSettings.disabled,['draw']);
  assert.equal(saved.toolSettings.providers.reply_voice,'');
  assert.equal((await raw('tool-settings',update)).status,400);
  const disk=JSON.parse(readFileSync(cwd+'/config/harness.json','utf8'));
  assert.deepEqual(disk.tools.providers,update.providers);
  assert.equal(disk.persona,undefined);
});

test('archive retention changes require confirmation and preserve unrelated local settings',async t=>{
  const {cwd,api,raw}=await instance(t);
  const file=cwd+'/config/harness.json';
  const disk=JSON.parse(readFileSync(file));
  assert.equal((await api()).archiveRetentionDays,0);
  const change={previous:0,next:30};
  assert.equal((await raw('archive-retention',change)).status,400);
  assert.equal((await raw('archive-retention',{...change,next:-1,confirmed:true})).status,400);
  assert.equal((await api('archive-retention',{...change,confirmed:true})).archiveRetentionDays,30);
  assert.deepEqual(JSON.parse(readFileSync(file)),{...disk,groupArchive:{retentionDays:30}});
  assert.equal((await raw('archive-retention',{...change,confirmed:true})).status,400);
  assert.equal((await api('archive-retention',{previous:30,next:0,confirmed:true})).archiveRetentionDays,0);
});

test('control stays online during drain, rejects a second restart and finishes the admitted reply once',async t=>{
  const {cwd,api,url,raw,until,proc}=await instance(t,['--pi','--onebot-send'],'supervisor');
  const peer=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(peer,'listening');
  t.after(()=>{for (const ws of peer.clients) ws.terminate();peer.close();});
  const calls=[];
  peer.on('connection',ws=>login(ws,calls));
  const first=await api('health');
  const connected=once(peer,'connection');
  await api('connect',{...prefs,url:'ws://127.0.0.1:'+peer.address().port+'/'});
  const [ws]=await connected;
  await until(s=>s.phase==='online');
  await api('send-mode',{enabled:true});
  const hold=cwd+'/hold-main';
  writeFileSync(hold,'1');
  try {
    ws.send(event(101));
    await until(()=>existsSync(cwd+'/working'));
    assert.equal((await raw('restart',{})).status,202);
    const during=await api('health');
    assert.equal(during.runtime.phase,'draining');
    assert.equal(during.instanceId,first.instanceId);
    assert.equal((await fetch(url)).status,200);
    assert.equal((await api()).runtimeOnly,true);
    const status=async origin=>{
      const attempt=new WebSocket(new URL('/onebot',url.replace('http://','ws://')),{
        headers:{'X-Client-Role':'Universal',Authorization:'Bearer demo',...(origin && {Origin:origin})},
      });
      const [error]=await once(attempt,'error');
      return error.message;
    };
    assert.match(await status(),/503/);
    assert.match(await status('http://other.example'),/403/);
    assert.equal((await raw('restart',{})).status,409);
    assert.equal((await raw('connect',prefs)).status,503);
    ws.send(event(102));
    await delay(60);
    assert.equal(calls.filter(c=>c.action==='send_group_msg').length,0);
  } finally {rmSync(hold,{force:true});}
  const next=await newInstance(api,first.instanceId);
  assert.equal(next.runtime.controlId,first.runtime.controlId);
  assert.equal(next.runtime.phase,'ready');
  assert.equal(proc.exitCode,null);
  assert.equal(calls.filter(c=>c.action==='send_group_msg').length,1);
  const rows=readFileSync(cwd+'/fixture-requests','utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(rows.map(row=>row.role),['interest','main']);
});

test('a crashed Bot Worker is replaced automatically while Web Control retains its port and diagnostics',async t=>{
  const {cwd,api,url,proc}=await instance(t,['--pi','--onebot-send'],'supervisor');
  const first=await api('health');
  const pid=()=>Number(readFileSync(cwd+'/runtime.pid','utf8'));
  const old=pid();
  assert.ok(old>1 && old!==proc.pid && old!==process.pid);
  process.kill(old,'SIGKILL');
  for(let i=0;i<100 && (await api('health')).runtime.phase==='ready';i++)await delay(10);
  const offline=await api();
  assert.equal(offline.runtimeOnly,true);
  assert.equal(offline.modelReady,false);
  assert.equal((await fetch(new URL('app.js',url))).status,200);
  const next=await newInstance(api,first.instanceId);
  assert.notEqual(pid(),old);
  assert.equal(first.runtime.controlId,next.runtime.controlId);
  assert.ok(next.runtime.events.some(e=>e.text.includes('自动重试')));
  assert.equal(next.modelReady,true);
  assert.equal(proc.exitCode,null);
});

test('a malformed runtime configuration leaves the console available for a manual retry without leaking its contents',async t=>{
  const {cwd,api,raw,url}=await instance(t);
  const before=await api('health');
  const file=cwd+'/config/harness.json';
  const config=readFileSync(file,'utf8');
  writeFileSync(file,'{"private-fixture-secret":');
  assert.equal((await raw('restart',{})).status,202);
  let state;
  for(let i=0;i<150;i++) {
    state=await api();
    if (state.runtime.phase==='backoff') break;
    await delay(25);
  }
  assert.equal(state.runtime.phase,'backoff');
  assert.equal(state.canRestart,true);
  assert.equal(state.instanceId,before.instanceId);
  assert.doesNotMatch(JSON.stringify(state),/private-fixture-secret/);
  assert.equal((await fetch(url)).status,200);
  writeFileSync(file,config);
  assert.equal((await raw('restart',{})).status,202);
  const restored=await newInstance(api,before.instanceId);
  assert.equal(restored.runtime.controlId,before.runtime.controlId);
  assert.equal((await api()).phase,'idle');
});

test('a POST started before worker handover cannot write to the replacement',async t=>{
  const {api,url,raw,cwd}=await instance(t);
  const initial=await api('health');
  const input=JSON.stringify(prefs);
  const request=httpRequest(new URL('/api/save',url),{
    method:'POST',agent:false,
    headers:{Origin:new URL(url).origin,'X-Pot':'admin','Content-Type':'application/json',
      'Content-Length':Buffer.byteLength(input),Expect:'100-continue'},
  });
  t.after(()=>request.destroy());
  const ready=once(request,'continue');
  const response=once(request,'response');
  request.flushHeaders();
  await ready;
  request.write(input.slice(0,12));
  assert.equal((await raw('restart',{})).status,202);
  const current=await newInstance(api,initial.instanceId);
  assert.equal(current.runtime.controlId,initial.runtime.controlId);
  request.end(input.slice(12));
  const [res]=await response;
  res.resume();
  assert.equal(res.statusCode,409);
  assert.equal(existsSync(cwd+'/config/admin.local.json'),false);
});

async function heldRestart(t) {
  const instanceData=await instance(t,['--pi','--onebot-send'],'supervisor',false,{timeout:41000});
  const {cwd,api,raw,until}=instanceData;
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>{ for(const ws of server.clients) ws.terminate(); server.close(); });
  const calls=[];
  server.on('connection',ws=>login(ws,calls));
  const connected=once(server,'connection');
  await api('connect',{...prefs,url:'ws://127.0.0.1:'+server.address().port+'/'});
  const [ws]=await connected;
  await until(s=>s.phase==='online');
  await api('send-mode',{enabled:true});
  writeFileSync(cwd+'/hold-main','1');
  ws.send(event(601));
  await until(()=>existsSync(cwd+'/working'));
  const accepted=await raw('restart',{});
  assert.equal(accepted.status,202);
  const {instanceId}=await accepted.json();
  assert.equal((await api('health')).runtime.phase,'draining');
  ws.once('close',()=>rmSync(cwd+'/hold-main',{force:true}));
  return {...instanceData,instanceId,calls};
}

test('SIGTERM during drain interrupts the wait, flushes usage and closes before the supervisor kill deadline',
  {skip:process.platform==='win32',timeout:14000},async t=>{
    const {proc,cwd,calls}=await heldRestart(t);
    const exit=once(proc,'exit');
    const start=Date.now();
    proc.kill('SIGTERM');
    const [code]=await exit;
    assert.equal(code,0);
    assert.ok(Date.now()-start<10000);
    const usage=JSON.parse(readFileSync(cwd+'/config/token-usage.local.json','utf8'));
    assert.ok(usage.all.some(row=>row.role==='main' && row.failed===1));
    assert.equal(calls.some(c=>c.action==='send_group_msg'),false);
  });

test('an actual twenty-second drain deadline cancels unfinished work, saves state and starts one replacement',
  {timeout:40000},async t=>{
    const {api,instanceId,calls}=await heldRestart(t);
    const start=Date.now();
    let state;
    do {
      await delay(200);
      state=await api('health');
    } while(state.instanceId===instanceId && Date.now()-start<35000);
    assert.ok(Date.now()-start>=19000);
    assert.notEqual(state.instanceId,instanceId);
    assert.equal(state.runtime.phase,'ready');
    assert.equal(state.runtime.events.filter(e=>e.text.includes('等待任务超时')).length,1);
    assert.equal(calls.some(c=>c.action==='send_group_msg'),false);
    assert.equal((await api()).usage.all.rows.find(row=>row.role==='main').failed,1);
  });

test('server and IPC changes refuse a worker-only restart in the HTTP and CLI clients',async t=>{
  const {cwd,url,api,raw}=await instance(t);
  const initial=await api('health');
  for(const name of ['server.js','runtime/ipc.js']){
    const path=cwd+'/bin/admin/'+name;
    const old=readFileSync(path,'utf8');
    writeFileSync(path,old+'\n// changed control build\n');
    const res=await raw('restart',{});
    assert.equal(res.status,409);
    assert.equal((await res.json()).code,'CONTROL_RESTART_REQUIRED');
    assert.throws(()=>execFileSync(process.execPath,[cwd+'/bin/admin/restart.js','--port',new URL(url).port],
      {env:fakeEnv,encoding:'utf8',stdio:'pipe',timeout:4000}),err=>err.status===1 && /完整重启/.test(err.stderr));
    assert.throws(()=>execFileSync(process.execPath,[cwd+'/bin/admin/restart.js','--allow-full','--port',new URL(url).port],
      {env:fakeEnv,encoding:'utf8',stdio:'pipe',timeout:4000}),
      err=>err.status===1 && /未由 Pot Host 托管/.test(err.stderr));
    assert.equal((await api('health')).instanceId,initial.instanceId);
    writeFileSync(path,old);
  }
  assert.equal((await raw('restart',{})).status,202);
  assert.equal((await newInstance(api,initial.instanceId)).runtime.requiresFullRestart,false);
});

test('a failed initial selection closes the real Pi provider and cannot keep restarting a disabled bridge',async t=>{
  const {cwd,api}=await instance(t,['--pi','--qq-images','--qq-search'],'supervisor',false,{
    prepare(dir) {
      const path=dir+'/local-bridge.mjs';
      writeFileSync(path,readFileSync(path,'utf8').replace("writeFileSync('bridge.pid',String(process.pid));",
        "appendFileSync('starts',String(process.pid)+'\\n');").replace("method==='selection'?","method==='selection'?{}:false?"));
    },
  });
  const health=await api('health');
  assert.equal(health.runtime.phase,'ready');
  assert.equal(health.modelReady,false);
  assert.equal((await api()).images,undefined);
  await delay(1500);
  const pids=readFileSync(cwd+'/starts','utf8').trim().split('\n');
  assert.equal(pids.length,1);
  assert.throws(()=>process.kill(Number(pids[0]),0),{code:'ESRCH'});
});

test('sticker management persists hash-addressed files through worker IPC and restricts group access',async t=>{
  const {cwd,api,raw}=await instance(t);
  assert.deepEqual((await api('state')).stickerStats,{offered:0,selected:0,matched:0,delivered:0});
  const sharp=createRequire(root+'bin/package.json')('sharp');
  const original=await sharp({create:{width:96,height:80,channels:4,background:'#0055ff'}}).png().toBuffer();
  const scope='global';
  assert.equal((await raw('sticker-list',{scope:'a'.repeat(64)})).status,400);
  assert.equal((await raw('sticker-import',{data:'not an image',tags:'bad'})).status,400);
  await api('sticker-import',{tags:'害羞',data:original.toString('base64')});
  const data=await api('sticker-list',{scope});
  const [row]=data.items;
  assert.equal(row.tags,'害羞');
  assert.equal(row.uses,0);
  assert.match(row.digest,/^[0-9a-f]{64}$/);
  const target={scope,digest:row.digest};
  const path='stickers/'+scope+'/'+row.digest;
  const preview=await raw(path);
  assert.equal(preview.status,200);
  assert.equal(preview.headers.get('content-type'),'image/png');
  const file=cwd+'/memory/stickers/'+row.digest+'.png';
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()),readFileSync(file));
  await api('sticker-update',{...target,tags:'猫咪',favorite:true,enabled:false});
  assert.equal((await api('sticker-list',{scope,query:'害羞'})).items.length,0);
  const changed=(await api('sticker-list',{scope,query:'猫咪'})).items[0];
  assert.equal(changed.enabled,0);
  assert.equal(changed.favorite,1);
  assert.equal((await raw('sticker-delete',target)).status,400);
  await api('sticker-delete',{...target,confirmed:true});
  assert.equal(existsSync(file),false);
  assert.equal((await raw(path)).status,404);
});

test('image bytes, scoped profile reads and retained archive deletion cross the real control IPC',async t=>{
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const {cwd,api,raw,until}=await instance(t,['--pi','--onebot-send','--qq-images'],'supervisor',false,{
    prepare(dir){
      // Substitute only external QQ I/O in this throwaway installation.
      const gateway=dir+'/bin/plugin/qq/gateway.js';
      writeFileSync(gateway,readFileSync(gateway,'utf8')+[
        "\nimport {existsSync as exists} from 'node:fs';",
        "QQGateway.prototype.groupName=async()=> 'fixture';",
        "QQGateway.prototype.groupScope=async()=> 'all';",
        "QQGateway.prototype.start=async function(){",
        "  this.hooks.online('fixture');",
        "  const peer={kind:'group',id:'G'};",
        "  const {message,images,sender}=translate('123','GROUP_AT_MESSAGE_CREATE',{group_openid:'G',id:'test-image',timestamp:new Date().toISOString(),",
        "    author:{member_openid:'M'},content:'synthetic photo',attachments:[{content_type:'image/png',url:'fixture'}]});",
        "  this.hooks.receive(peer,message);",
        "  const poll=setInterval(()=>{if(exists('inject')){clearInterval(poll);this.hooks.receive(peer,message,images,sender);}},10);",
        "  poll.unref();",
        "};",
      ].join('\n'));
      const images=dir+'/bin/plugin/qq/images.js';
      writeFileSync(images,readFileSync(images,'utf8')+"\ndownloadImage=async()=>Buffer.from('"+png+"','base64');\n");
    },
  });
  await api('qq-connect',{appId:'123',appSecret:'fixture-only'});
  const mode=read=>api('qq-mode',{appId:'123',kind:'group',id:'G',read,reply:false});
  await mode(true);
  writeFileSync(cwd+'/inject','1');
  const state=await until(s=>s.entries.live.some(e=>e.images?.[0]?.digest));
  const {digest}=state.entries.live.find(e=>e.images?.[0]?.digest).images[0];
  const image=await raw('images/'+digest);
  assert.equal(image.status,200);
  assert.equal(image.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),Buffer.from(png,'base64'));
  assert.equal((await raw('images/'+'0'.repeat(64))).status,404);
  const group=state.archiveGroups[0].key,key=state.dialogues[0].profiles[0].key;
  assert.equal((await api('profile-read',{group,key})).key,key);
  assert.equal((await raw('profile-read',{group,key:'0'.repeat(64)})).status,400);
  const {through}=await api('group-messages',{group});
  assert.deepEqual((await api('archive-retained',{})).entries,[]);
  const fields={group,through,confirmed:true};
  assert.equal((await raw('archive-clear-retained',fields)).status,400);
  await mode(false);
  assert.equal((await raw('profile-read',{group,key})).status,400);
  assert.equal((await raw('group-messages',{group})).status,400);
  assert.equal((await raw('archive-clear',fields)).status,400);
  const rows=await api('archive-retained',{});
  assert.deepEqual(rows,{entries:[{group,through}]});
  assert.equal((await raw('archive-clear-retained',{group,through})).status,400);
  assert.equal((await raw('archive-clear-retained',{...fields,through:through+1})).status,400);
  await mode(true);
  assert.equal((await raw('archive-clear-retained',fields)).status,400);
  await mode(false);
  await api('archive-retained',{});
  await api('archive-clear-retained',fields);
  assert.deepEqual((await api('archive-retained',{})).entries,[]);
  await mode(true);
  assert.equal((await api('group-messages',{group})).items.length,0);
  await api('archive-clear',fields);
});

test('supervisor kills an unresponsive worker at the 32 second deadline before starting the replacement',
  {timeout:6000},async t=>{
    const {pathToFileURL}=await import('node:url');
    const dir=mkdtempSync(root+'bin/kill-deadline-');
    t.after(()=>rmSync(dir,{force:true,recursive:true}));
    for(const file of ['supervisor.js','ipc.js'])cpSync(root+'bin/admin/runtime/'+file,dir+'/'+file);
    // An actual child that deliberately ignores drain, with only the parent clock virtualized.
    writeFileSync(dir+'/worker.js',[
      "process.on('message',msg=>{if(msg.type==='stop' && !msg.drain)process.exit(0);});",
      "process.send({type:'ready',health:{modelReady:false,profile:'test',model:'test',provider:'test'}});",
    ].join('\n'));
    const {BotSupervisor}=await import(pathToFileURL(dir+'/supervisor.js').href);
    t.mock.timers.enable({apis:['setTimeout']});
    const start=Promise.withResolvers(),restart=Promise.withResolvers();
    let launches=0;
    const supervisor=new BotSupervisor(fakeEnv,[],()=>{(++launches===1?start:restart).resolve();});
    t.after(()=>supervisor.stop());
    supervisor.start();
    await start.promise;
    const first=supervisor.child,closed=once(first,'close');
    assert.equal(supervisor.restart(),true);
    t.mock.timers.tick(31999);
    assert.equal(supervisor.child,first);
    assert.equal(first.killed,false);
    t.mock.timers.tick(1);
    assert.equal(first.killed,true);
    await closed;
    await restart.promise;
    assert.equal(launches,2);
    assert.equal(supervisor.ready,true);
    assert.notEqual(supervisor.child.pid,first.pid);
    assert.ok(supervisor.snapshot().events.some(e=>e.text.includes('未按时响应')));
    await supervisor.stop();
  });

test('sticker import accepts a slow multi-MiB body and keeps the extra budget scoped to import',
  {timeout:35000},async t=>{
    const {api,raw,url}=await instance(t,[],false,false,{timeout:32000});
    const sharp=createRequire(root+'bin/package.json')('sharp');
    const {randomBytes}=await import('node:crypto');
    const png=await sharp(randomBytes(1400*1200*4),{raw:{width:1400,height:1200,channels:4}}).png().toBuffer();
    const input=JSON.stringify({tags:'slow import',data:png.toString('base64')});
    assert.ok(input.length>8*1024*1024 && input.length<12*1024*1024);
    const req=httpRequest(new URL('/api/sticker-import',url),{
      method:'POST',agent:false,
      headers:{Origin:new URL(url).origin,'X-Pot':'admin','Content-Type':'application/json','Content-Length':input.length},
    });
    t.after(()=>req.destroy());
    const response=once(req,'response');
    req.write(input.slice(0,16384));
    await Promise.race([delay(10500),response.then(()=>assert.fail('upload ended early'))]);
    req.end(input.slice(16384));
    const [res]=await response;
    res.resume();
    assert.equal(res.statusCode,200);
    const {items}=await api('sticker-list',{scope:'global'});
    assert.equal(items.length,1);
    assert.equal(items[0].tags,'slow import');
    assert.equal((await raw('sticker-update',{data:'A'.repeat(17000)})).status,413);
  });

test('Web Control can confirm removal of a retained group without browsing any of its stickers',async t=>{
  const {StickerLibrary}=await import('../../bin/harness/stickers/library.js');
  const {hash}=await import('../../bin/shared/storage.js');
  const {api,cwd,raw}=await instance(t);
  const library=new StickerLibrary(join(cwd,'memory'),()=>{},()=>assert.fail('invalid storage'));
  const sharp=createRequire(root+'bin/package.json')('sharp');
  const data=await sharp({create:{width:12,height:16,channels:3,background:'#7219fa'}}).png().toBuffer();
  const groupId='qq:1:group:offline';
  library.learn({id:'sample',groupId,userId:'fake',sticker:true,attachments:[{id:'id',kind:'image'}]},
    data,{summary:'secret tags',sticker:{reusable:true,mood:'开心',scene:'庆祝朋友获奖'}},()=>true);
  await library.idle();
  const scope=hash(groupId);
  const [row]=library.list(scope).items;
  await library.close();
  const {entries}=await api('sticker-retained',{});
  assert.equal(entries.length,1);
  assert.equal(entries[0].scope,scope);
  assert.doesNotMatch(JSON.stringify(entries),/secret tags|offline|digest/);
  assert.equal((await raw('sticker-list',{scope})).status,400);
  assert.equal((await raw('stickers/'+scope+'/'+row.digest)).status,400);
  const body={scope,token:entries[0].token,confirmed:true};
  assert.equal((await raw('sticker-clear-retained',{...body,confirmed:false})).status,400);
  await api('sticker-clear-retained',body);
  assert.deepEqual((await api('sticker-retained',{})).entries,[]);
  assert.equal((await raw('sticker-clear-retained',body)).status,400);
  assert.ok(!existsSync(join(cwd,'memory/stickers',row.digest+'.png')));
});

test('supervisor reports a nonzero worker shutdown instead of acknowledging a clean control stop',async t=>{
  const {pathToFileURL}=await import('node:url');
  const dir=mkdtempSync(root+'bin/failed-worker-stop-');
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  for(const file of ['supervisor.js','ipc.js'])cpSync(root+'bin/admin/runtime/'+file,dir+'/'+file);
  writeFileSync(dir+'/worker.js',[
    "process.on('message',message=>{if(message.type==='stop')process.exit(3);});",
    "process.send({type:'ready',health:{modelReady:false,profile:'test',model:'test',provider:'test'}});",
  ].join('\n'));
  const {BotSupervisor}=await import(pathToFileURL(dir+'/supervisor.js').href);
  const ready=Promise.withResolvers();
  const supervisor=new BotSupervisor(fakeEnv,[],ready.resolve);
  supervisor.start();
  await ready.promise;
  await assert.rejects(supervisor.stop(true),/did not close cleanly/);
  assert.equal(supervisor.snapshot().phase,'stopping');
});

test('hosted preflight detects a missing transitive worker dependency before interrupting a healthy instance',async t=>{
  const {cwd,api,raw}=await instance(t,[],false,process.platform==='win32'?true:'sh');
  const old=await api('health');
  const path=cwd+'/bin/shared/abort.js';
  assert.ok(existsSync(path));
  rmSync(path);
  const pending=raw('restart',{}, {'X-Pot-Full-Restart':'cli'});
  const state=await api('health');
  assert.equal(state.runtime.phase,'ready');
  const result=await pending;
  assert.equal(result.status,409);
  assert.equal((await result.json()).code,'CONTROL_BUILD_INVALID');
  const after=await api('health');
  assert.equal(after.instanceId,old.instanceId);
  assert.equal(after.runtime.controlId,old.runtime.controlId);
});

test('a lost first Pi handshake is retried once without restarting the controller',async t=>{
  const {cwd,api}=await instance(t,['--pi'],'supervisor',false,{
    prepare(dir) {
      const path=dir+'/local-bridge.mjs';
      writeFileSync(path,readFileSync(path,'utf8').replace("writeFileSync('bridge.pid',String(process.pid));",
        "appendFileSync('attempts',String(process.pid)+'\\n');"+
        "if(!existsSync('once')){writeFileSync('once','done');process.exit(3);}"));
    },
  });
  const h=await api('health');
  assert.equal(h.modelReady,true);
  assert.equal(h.runtime.phase,'ready');
  const pids=readFileSync(cwd+'/attempts','utf8').trim().split('\n');
  assert.equal(pids.length,2);
  assert.notEqual(pids[0],pids[1]);
  assert.equal(h.runtime.events.some(e=>e.text.includes('自动重试')),false);
});
