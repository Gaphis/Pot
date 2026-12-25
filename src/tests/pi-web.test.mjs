import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {LoginFlow} from '../../bin/bridge/auth-flow.js';
import {isLoginTarget} from '../../bin/bridge/login-browser.js';

test('Windows login keeps the OpenAI callback checks',()=>{
  const url=new URL('https://auth.openai.com/oauth/authorize');
  url.searchParams.set('state','fixture');
  url.searchParams.set('response_type','code');
  url.searchParams.set('redirect_uri','http://localhost:1455/auth/callback');
  assert.equal(isLoginTarget('openai-codex',url.href),true);
  assert.equal(isLoginTarget('openai',url.href),false);
  assert.equal(isLoginTarget('openai-codex','https://auth.openai.com/codex/device'),true);
  for(const invalid of ['file:///test','https://auth.openai.com.evil.invalid/codex/device',
    'https://auth.openai.com/codex/device?url=bad','https://user@auth.openai.com/codex/device',
    'https://auth.openai.com/other','http://auth.openai.com/codex/device']){
    assert.equal(isLoginTarget('openai-codex',invalid),false);
  }
  url.searchParams.set('redirect_uri','https://example.org');
  assert.equal(isLoginTarget('openai-codex',url.href),false);
});

test('browser and device flows share the Pi-issued link, not later documentation or stale links',async()=>{
  const flow=new LoginFlow('google-ai-ultra','oauth');
  let notify;
  flow.start(async interaction=>{
    notify=interaction.notify;
    notify({type:'auth_url',url:'https://accounts.google.com/o/oauth2/v2/auth?state=test'});
    notify({type:'info',message:'terms',links:[{label:'Read',url:'https://example.org/terms'}]});
    await interaction.prompt({type:'manual_code',message:'OAuth'});
  });
  const notice=flow.snapshot().notice;
  assert.equal(notice.info,'terms');
  assert.equal(notice.links[0].label,'Read');
  assert.equal(flow.browserTarget(notice.linkId),'https://accounts.google.com/o/oauth2/v2/auth?state=test');
  assert.equal(flow.browserTarget('https://example.org/terms'),undefined);
  notify({type:'device_code',userCode:'fixture',verificationUri:'https://github.com/login/device'});
  const device=flow.snapshot().notice;
  assert.equal(flow.browserTarget(notice.linkId),undefined);
  assert.equal(flow.browserTarget(device.linkId),'https://github.com/login/device');
  await flow.cancel();
  assert.equal(flow.browserTarget(device.linkId),undefined);
  for(const url of ['file:///test','https://user:pass@example.org/','http://example.org','javascript:alert()']){
    assert.equal(isLoginTarget('github-copilot',url),false);
  }
  assert.equal(isLoginTarget('github-copilot','https://github.com/login/device'),true);
  assert.equal(isLoginTarget('anthropic','https://claude.ai/oauth/authorize?state=demo'),true);
});

const root=fileURLToPath(new URL('../../',import.meta.url));
test('Pi prompts are single-use, reject config expressions, and never return a credential or exception',async()=>{
  const flow=new LoginFlow('example','api_key');
  flow.start(async interaction=>{
    const region=await interaction.prompt({type:'text',message:'Region'});
    const key=await interaction.prompt({type:'secret',message:'Key'});
    assert.equal(region,'us');
    assert.equal(key,'fixture-value');
    return {key};
  });
  const first=flow.snapshot().prompt.id;
  assert.ok(flow.answer(first,'us'));
  await wait(0);
  const second=flow.snapshot().prompt.id;
  assert.equal(flow.answer(first,'stale'),false);
  assert.equal(flow.answer(second,' !command'),false);
  assert.equal(flow.answer(second,'$NAME'),false);
  assert.equal(flow.answer(second,'fixture-value'),true);
  await wait(0);
  assert.deepEqual(flow.snapshot(),{phase:'success',provider:'example',method:'api_key'});
  const failed=new LoginFlow('example','oauth');
  failed.start(async()=>{throw Error('sensitive-credential');});
  await wait(0);
  assert.deepEqual(failed.snapshot(),{phase:'failed',provider:'example',method:'oauth',
    failure:{stage:'start',code:'PI_LOGIN'}});
});

test('login diagnostics retain the failed step without retaining tokens, URLs or raw provider bodies',async()=>{
  const reported=[];
  const flow=new LoginFlow('openai-codex','oauth',result=>reported.push(result));
  flow.start(async({notify})=>{
    notify({type:'auth_url',url:'https://example.org/?state=private'});
    notify({type:'progress',message:'Exchanging authorization code for tokens...'});
    throw new Error('OpenAI Codex token exchange failed (403): private response');
  });
  await wait(0);
  assert.deepEqual(reported,[{stage:'exchange',code:'HTTP_403'}]);
  assert.doesNotMatch(JSON.stringify(flow.snapshot()),/private|example\.org/);
  const net=new LoginFlow('openai-codex','oauth');
  net.start(async()=>{throw new TypeError('fetch failed',{cause:Object.assign(new Error('private'),{code:'ECONNREFUSED'})});});
  await wait(0);
  assert.equal(net.snapshot().failure.code,'ECONNREFUSED');
});

test('Pi OAuth handles device codes, browser callback winning a manual prompt and cancellation',async()=>{
  const browser=new LoginFlow('demo','oauth');
  const callback=new AbortController();
  browser.start(async({notify,prompt})=>{
    notify({type:'auth_url',url:'https://example.org/login'});
    await prompt({type:'manual_code',message:'Paste code',signal:callback.signal}).catch(()=>{});
  });
  assert.equal(browser.snapshot().notice.link,'https://example.org/login');
  const step=browser.snapshot().prompt.id;
  callback.abort();
  assert.equal(browser.answer(step,'late'),false);
  await wait(0);
  assert.equal(browser.snapshot().phase,'success');
  const device=new LoginFlow('demo','oauth');
  device.start(async({notify,prompt})=>{
    const method=await prompt({type:'select',message:'Method',options:[{id:'device',label:'Code'}]});
    assert.equal(method,'device');
    notify({type:'device_code',verificationUri:'https://example.org/start',userCode:'ABCD'});
    notify({type:'progress',message:'Waiting'});
    await prompt({type:'text',message:'Continue'});
  });
  const id=device.snapshot().prompt.id;
  assert.equal(device.answer(id,'unsupported'),false);
  assert.ok(device.answer(id,'device'));
  await wait(0);
  assert.equal(device.snapshot().notice.code,'ABCD');
  assert.equal(device.snapshot().progress,'Waiting');
  await device.cancel();
  assert.deepEqual(device.snapshot(),{phase:'cancelled',method:'oauth',provider:'demo'});
  const unsafe=new LoginFlow('demo','oauth');
  unsafe.start(async({notify,prompt})=>{
    notify({type:'auth_url',url:'javascript:alert()'});
    await prompt({type:'text',message:'Continue'});
  });
  assert.equal(unsafe.snapshot().notice.link,undefined);
  await unsafe.cancel();
});

test('Pi web frame isolates its login steps, lists native providers and persists choices only in the Pi profile',
  {timeout:30000},async t=>{
  const cwd=mkdtempSync(root+'tmp/pi-frame-');
  const profile=cwd+'/agent';
  const child=spawn(process.execPath,[root+'bin/admin/server.js','--port','0','--pi','--settings',cwd+'/admin.local.json'],{
    cwd,env:{HOME:cwd,PATH:process.env.PATH,PI_CODING_AGENT_DIR:profile,PI_OFFLINE:'1'},
    stdio:['ignore','pipe','pipe'],
  });
  const closed=once(child,'close');
  t.after(async()=>{child.kill();await closed;rmSync(cwd,{recursive:true,force:true});});
  const [stdout]=await once(child.stdout,'data',{signal:AbortSignal.timeout(10000)});
  const pot=new URL(stdout.toString().trim().split(' ')[1]).origin;
  const send=(origin,path,body,headers={})=>fetch(origin+path,{method:'POST',
    headers:{'Content-Type':'application/json',Origin:origin,...headers},body:JSON.stringify(body)});
  const admin={'X-Pot':'admin'};
  assert.equal((await send(pot,'/api/pi-session',{})).status,403);
  assert.equal((await send(pot,'/api/pi-session',{key:'not-accepted'},admin)).status,400);
  assert.equal((await send(pot,'/api/pi-session',{},{...admin,Origin:'http://example.org'})).status,403);
  const {port,ticket}=await (await send(pot,'/api/pi-session',{},admin)).json();
  const pi='http://127.0.0.1:'+port;
  const html=await fetch(pi+'/');
  assert.ok(html.headers.get('content-security-policy').includes('frame-ancestors '+pot));
  assert.ok(!(await html.text()).includes(ticket));
  const session={'X-Pi-Session':ticket};
  assert.equal((await send(pi,'/catalog',{})).status,403);
  assert.equal((await send(pi,'/catalog',{},{...session,Origin:pot})).status,403);
  const call=async(path,body={},expected=200)=>{
    const res=await send(pi,'/'+path,body,session);
    const text=await res.text();
    assert.doesNotMatch(text,/isolated-fixture|access_token|refresh_token/);
    assert.equal(res.status,expected,text);
    return JSON.parse(text);
  };
  async function status(test){
    for(let i=0;i<100;i++){
      const result=await call('status');
      if(test(result))return result;
      await wait(25);
    }
    assert.fail('Pi login timed out');
  }
  const {providers}=await call('catalog');
  assert.ok(providers.length>=40);
  assert.equal(providers.find(p=>p.id==='openai-codex').oauth,true);
  assert.equal(providers.find(p=>p.id==='openai-codex').apiKey,false);
  assert.equal(providers.find(p=>p.id==='deepseek').apiKey,true);
  assert.ok(providers.some(p=>p.apiKey&&p.oauth));
  const codex={provider:'openai-codex'};
  await call('open-browser',{url:'https://example.org'},400);
  await call('open-browser',{},400);
  await call('open-browser',{id:ticket},409);
  await call('login',{...codex,method:'api_key'},400);
  await call('login',{...codex,method:'oauth'});
  const methods=await status(x=>x.prompt?.type==='select');
  assert.deepEqual(methods.prompt.options.map(o=>o.id),['browser','device_code']);
  const health=async()=>await (await fetch(pot+'/api/health',{headers:admin})).json();
  assert.deepEqual((await health()).piLogin,{provider:'openai-codex',stage:'select'});
  await call('login',{provider:'deepseek',method:'api_key'},409);
  await call('cancel');
  assert.equal((await call('status')).phase,'cancelled');
  assert.equal((await health()).piLogin,undefined);
  // The CLI can change auth.json while the web modal stays open.
  const auth=profile+'/auth.json';
  writeFileSync(auth,JSON.stringify({'openai-codex':{type:'oauth',access:'isolated-fixture',refresh:'isolated-fixture',expires:Date.now()+3600000}}));
  const synced=await call('sync');
  assert.ok(synced.providers.find(p=>p.id==='openai-codex').configured);
  assert.ok((await call('models',codex)).models.length>0);
  await call('logout',codex);
  const ds={provider:'deepseek'};
  await call('select',{...ds,model:'deepseek-flash'},400);
  await call('login',{...ds,method:'api_key'});
  const challenge=await status(x=>x.prompt?.type==='secret');
  await call('answer',{id:challenge.prompt.id,value:'!unexpected'},400);
  await call('answer',{id:challenge.prompt.id,value:'isolated-fixture'});
  assert.equal((await status(x=>x.phase!=='pending')).phase,'success');
  assert.equal(JSON.parse(readFileSync(profile+'/auth.json')).deepseek.key,'isolated-fixture');
  assert.ok((await call('models',ds)).models.some(m=>m.id==='deepseek-flash'));
  const selected={...ds,model:'deepseek-flash'};
  const flash=(await call('models',ds)).models.find(m=>m.id===selected.model);
  assert.deepEqual(flash.levels,['off','low','high','max']);
  assert.equal(flash.defaultLevel,'off');
  await call('select',{...selected,thinkingLevel:'medium'},400);
  await call('select',{...selected,thinkingLevel:'high'});
  assert.equal((await call('models',ds)).models.find(m=>m.id===selected.model).savedLevel,'high');
  await call('select',{...selected,thinkingLevel:null});
  assert.equal((await call('models',ds)).models.find(m=>m.id===selected.model).savedLevel,undefined);
  await call('select',{...ds,model:'not-a-model'},400);
  await call('select',{...ds,model:'deepseek-flash'});
  const settings=JSON.parse(readFileSync(profile+'/settings.json'));
  assert.equal(settings.defaultProvider,'deepseek');
  assert.equal(settings.defaultModel,'deepseek-flash');
  const assignments={main:{thinkingLevel:'high'},interest:{...ds,model:'deepseek-v4-pro'},vision:selected,
    detail:{thinkingLevel:'off'},compact:{thinkingLevel:'high'},web:selected,mention:selected,personality:selected,outbound:selected};
  await call('agents/save',{agents:assignments});
  const routes=await call('agents');
  assert.deepEqual(routes.defaultModel,selected);
  assert.deepEqual(routes.agents,assignments);
  assert.deepEqual(routes.inheritFrom,{compact:'interest',mainCompact:'main',detail:'vision',draw:'main',web:'main',mention:'interest',personality:'main',outbound:'interest'});
  assert.equal(routes.roles.length,13);
  assert.ok(routes.roles.includes('outbound'));
  assert.ok(routes.roles.includes('personality'));
  assert.ok(routes.roles.includes('mention'));
  assert.ok(routes.roles.includes('web'));
  assert.ok(routes.providers.find(p=>p.id==='deepseek').models.some(m=>m.images && m.id===selected.model));
  assert.deepEqual(routes.providers.find(p=>p.id==='deepseek').models.find(m=>m.id===selected.model).levels,flash.levels);
  for(const agents of [{draw:selected},{vision:assignments.interest},{detail:assignments.interest},
    {interest:assignments.interest,compact:{thinkingLevel:'low'}},
    {main:{thinkingLevel:'medium'}},{interest:{...selected,thinkingLevel:'auto'}},
    {interest:{thinkingLevel:'xhigh'}},{main:{model:selected.model,thinkingLevel:'low'}},
    {main:{...codex,model:'gpt-6.1-terra'}},{fake:selected},{main:{...selected,apiKey:'do-not-accept'}}]){
    await call('agents/save',{agents},400);
  }
  assert.deepEqual(JSON.parse(readFileSync(profile+'/pot-models.json')),assignments);
  assert.deepEqual(JSON.parse(readFileSync(profile+'/settings.json')),settings);
  await call('agents/save',{agents:{}});
  assert.deepEqual((await call('agents')).agents,{});
  const panel=await (await fetch(pot+'/api/state',{headers:admin})).text();
  assert.ok(!panel.includes(ticket) && !panel.includes('isolated-fixture'));
  assert.ok(!existsSync(cwd+'/auth.json'));
  await call('logout',ds);
  assert.ok(!JSON.parse(readFileSync(profile+'/auth.json')).deepseek);
  assert.equal((await send(pot,'/api/pi-session-close',{ticket},admin)).status,200);
  await assert.rejects(fetch(pi+'/'));
});
