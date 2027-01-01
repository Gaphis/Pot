import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { mainTools } from '../../bin/harness/main-tools.js';
import { toolPolicy } from '../../bin/harness/tools.js';
const timers=(phase,text='取消刚才的提醒')=>mainTools.resolve({
  triggers:[{groupId:'G',id:'request',userId:'sender',text,attachments:[]}],scheduleEnabled:true,
  scheduleFeedback:phase==='initial'?undefined:{action:'list',purpose:phase}},toolPolicy.parse({}),'fixture');
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PiProvider } from '../../bin/harness/pi-provider.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const ds = { provider: 'deepseek', model: 'deepseek-flash' };
const complete = (id, content, extra = {}) => ({
  id, method: 'complete', params: { ...ds, messages: [{ role: 'user', content }], ...extra },
});
const hello = { id: 'hello', method: 'hello' };

function start(t, flags = [], fixture = false, env = {}) {
  const preload = fixture ? ['--import', './src/tests/offline-http.mjs'] : [];
  const proc = spawn(process.execPath, [...preload, 'bin/bridge/bridge.js', ...flags], {
    cwd: root, timeout: 10000,
    env: { ...process.env, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', ...env },
  });
  const closed = once(proc, 'close');
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    proc.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
    assert.equal(stderr, '');
    assert.equal((await lines.next()).done, true);
  });
  function send(request) {
    proc.stdin.write((typeof request === 'string' ? request : JSON.stringify(request)) + '\n');
  }
  async function read() {
    const { value } = await lines.next();
    assert.ok(value, stderr || 'Bridge closed without responding');
    assert.doesNotMatch(value, /offline-fixture|private reasoning/);
    return JSON.parse(value);
  }
  return { send, read, end: () => proc.stdin.end(), async call(request) { send(request); return read(); } };
}

test('Codex receives the task UUID through the host and bridge without changing usage counters',async()=>{
  const {createPi}=await import('../../bin/bridge/pi.js');
  const {requestSchema}=await import('../../bin/bridge/protocol.js');
  const {PiProvider}=await import('../../bin/harness/pi-provider.js');
  const target={provider:'openai-codex',model:'gpt-6-luna',reasoning:'none'};
  const sessions=[],seen=[];
  const runtime={
    getModel:(provider,id)=>({provider,id,reasoning:false,input:['text'],api:'openai-codex-responses'}),
    async completeSimple(model,ctx,opts){
      seen.push([opts.sessionId,opts.transport]);
      opts.onProviderStreamEvent({response:{usage:{input_tokens_details:{cached_tokens:1280}}}});
      return {stopReason:'stop',content:[{type:'text',text:'OK'}],
        usage:{input:192,output:21,cacheRead:1280,cacheWrite:0,totalTokens:1493}};
    },
  };
  const pi=createPi({deepseek:false,openai:false},undefined,{
    runtime,selection:{...target,ready:true,images:true,search:false},
  });
  // Loop back the JSONL frame without opening a child process or using local credentials.
  const host=Object.assign(Object.create(PiProvider.prototype),{native:true,
    async exchange(method,params,signal,timeout,decode){
      const frame=requestSchema.parse({id:'test',method,params});
      const result=await pi.complete(frame.params,signal);
      return decode(result,result.usage);
    },
  });
  const request={content:'test',signal:AbortSignal.timeout(5000),timeoutMs:5000};
  for(const role of ['interest','main','compact','mainCompact','vision','detail','memory','rag']){
    const cacheSessionId=randomUUID();
    sessions.push([cacheSessionId,['main','interest'].includes(role)?undefined:'sse']);
    const {usage}=await host.complete({...request,role,cacheSessionId},target);
    assert.deepEqual(usage,{input:192,output:21,cacheRead:1280,cacheWrite:0,totalTokens:1493,cacheReported:true});
  }
  assert.deepEqual(seen,sessions);
  assert.equal(requestSchema.safeParse(complete('bad','test',{...target,role:'interest',sessionId:'qq:1:group:G'})).success,false);
});

test('Codex vision, image details and main captions do not retain or replace one another’s image context',async t=>{
  const {createPi}=await import('../../bin/bridge/pi.js');
  const {fingerprint}=await import('../../bin/bridge/image-file.js');
  const dir=mkdtempSync(root+'tmp/media-context-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  const imageSha256=fingerprint(png);
  writeFileSync(dir+'/'+imageSha256+'.bin',png);
  const provider='openai-codex',model='test',contexts=[],seen=[];
  const runtime={getModel:()=>({provider,id:model,input:['text','image'],api:'openai-codex-responses',reasoning:false}),
    async completeSimple(m,context,options){
      contexts.push(context);
      const blocks=context.messages[0].content;
      seen.push([options.sessionId,options.transport,blocks.map(b=>b.type)]);
      return {content:[{type:'text',text:'ok'}],stopReason:'stop',usage:{input:100,output:1,cacheRead:0,cacheWrite:0,totalTokens:101}};
    }};
  const pi=createPi({openai:false,deepseek:false},dir,{runtime,selection:{model,provider,ready:true,images:true,reasoning:'none'}});
  const ids={main:randomUUID(),detail:randomUUID(),vision:randomUUID()};
  for(const role of ['vision','main','detail','vision']){
    await pi.complete({provider,model,imageSha256,role,sessionId:ids[role],system:role,messages:[{role:'user',content:role}]},AbortSignal.timeout(1000));
    assert.deepEqual(seen.at(-1),[ids[role],'sse',role==='detail'?['image','text']:['text','image']]);
    assert.equal(contexts.at(-1).messages[0].content,role);
  }
  assert.equal(contexts[0],contexts[3]);
  assert.equal(new Set(contexts).size,3);
  assert.deepEqual(contexts.map(c=>c.systemPrompt),['vision','main','detail','vision']);
});

test('Pi credentials stay in Pi for model requests and web search, including a stored DeepSeek key',async t=>{
  const dir=mkdtempSync(root+'tmp/pi-auth-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(dir+'/auth.json',JSON.stringify({deepseek:{type:'api_key',key:'offline-fixture'}}),{mode:0o600});
  writeFileSync(dir+'/settings.json',JSON.stringify({defaultProvider:'deepseek',defaultModel:'deepseek-flash'}));
  const {call}=start(t,['--pi-settings'],true,{PI_CODING_AGENT_DIR:dir,PI_OFFLINE:'1',TEST_PI_FILE_AUTH:'1'});
  assert.deepEqual((await call({id:'selected',method:'selection'})).result,{
    ...ds,reasoning:'none',ready:true,images:true,search:true,searchPlugin:'deepseek-search',
  });
  assert.equal((await call(complete('reply','Reply only with OK.'))).result.text,'OK');
  assert.equal((await call({id:'search',method:'search',params:{query:'no results'}})).result.results.length,0);
  assert.equal((await call(complete('other','hi',{model:'deepseek-v4-pro'}))).error.code,'DISABLED');
  assert.equal((await call({id:'auth',method:'selection',params:{key:'test'}})).error.code,'INVALID_REQUEST');
});

test('Pi thinking levels are inherited and applied to the SDK request, with independent same-model overrides',async t=>{
  const dir=mkdtempSync(root+'tmp/pi-thinking-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(dir+'/auth.json',JSON.stringify({deepseek:{type:'api_key',key:'offline-fixture'}}),{mode:0o600});
  writeFileSync(dir+'/settings.json',JSON.stringify({defaultProvider:ds.provider,defaultModel:ds.model,
    defaultThinkingLevel:'off',modelThinkingLevels:{'deepseek/deepseek-flash':'low'}}));
  writeFileSync(dir+'/pot-models.json',JSON.stringify({
    main:{thinkingLevel:'high'},interest:{...ds,thinkingLevel:'off'},compact:{thinkingLevel:'low'},
    vision:{...ds,thinkingLevel:'high'},detail:{thinkingLevel:'max'},memory:ds,
  }));
  const {call}=start(t,['--pi-settings'],true,{PI_CODING_AGENT_DIR:dir,PI_OFFLINE:'1',TEST_PI_FILE_AUTH:'1'});
  const {result}=await call({method:'selection',id:'selection'});
  assert.equal(result.reasoning,'low');
  assert.equal(result.agents.main.model,ds.model);
  assert.equal(result.agents.detail.reasoning,'max');
  for(const [role,expected] of Object.entries({main:'high',mainCompact:'high',interest:'none',compact:'low',
    vision:'high',detail:'max',memory:'low',rag:'low'})){
    const response=await call(complete(role,'check routing',{role,reasoning:'none'}));
    assert.equal(response.result?.reasoning,expected,role);
    const payload=JSON.parse(response.result.text);
    if(expected==='none')assert.equal(payload.thinking.type,'disabled');
    else assert.equal(payload.reasoning_effort,expected,role);
  }
});

test('Pi Bridge enforces per-agent models across providers, including inherited compaction and image targets',async t=>{
  const dir=mkdtempSync(root+'tmp/pi-roles-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key={type:'api_key',key:'offline-fixture'};
  const main={provider:'openai',model:'gpt-4.1'};
  writeFileSync(dir+'/auth.json',JSON.stringify({deepseek:key,openai:key}),{mode:0o600});
  writeFileSync(dir+'/settings.json',JSON.stringify({defaultProvider:ds.provider,defaultModel:ds.model}));
  writeFileSync(dir+'/pot-models.json',JSON.stringify({main,memory:main,vision:main}));
  const {call}=start(t,['--pi-settings'],true,{PI_CODING_AGENT_DIR:dir,PI_OFFLINE:'1',TEST_PI_FILE_AUTH:'1'});
  const {result}=await call({method:'selection',id:'selection'});
  assert.equal(result.agents.main.ready,true);
  assert.equal(result.agents.vision.images,true);
  for(const role of ['main','interest','memory','rag','compact','mainCompact','vision','detail']){
    const useMain=['main','mainCompact','memory','vision','detail'].includes(role);
    const allowed=useMain?main:ds;
    const denied=useMain?ds:main;
    const response=await call(complete(role,'Reply only with OK.',{role,...allowed}));
    assert.equal(response.result?.provider,allowed.provider,role+': '+response.error?.code);
    assert.equal(response.result.model,allowed.model);
    assert.equal((await call(complete('deny-'+role,'test',{role,...denied}))).error.code,'DISABLED');
  }
  assert.equal((await call({method:'search',id:'search',params:{query:'no results'}})).error.code,'DISABLED');
});

test('offline handshake, catalogs and opt-in gate', async t => {
  const { call } = start(t);
  assert.deepEqual((await call(hello)).result, {
    protocolVersion: 1, enabled: { deepseek: false, openai: false },capabilities:['connectionTimeoutMs'],
  });
  const catalog = async provider => (await call({ id: 'list', method: 'models', params: { provider } })).result;
  assert.ok((await catalog('deepseek')).some(m => m.id === ds.model && m.reasoning.includes('none')));
  const openai = await catalog('openai');
  for (const id of ['gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna']) {
    assert.ok(openai.some(m => m.id === id));
  }
  assert.equal((await call(complete('a', 'hi', ds))).error.code, 'DISABLED');
  assert.equal((await call(complete('b', 'hi', { ...ds, reasoning: 'medium' }))).error.code, 'UNSUPPORTED_REASONING');
  assert.equal((await call(complete('c', 'hi', { model: 'unknown' }))).error.code, 'UNKNOWN_MODEL');
});

test('missing key, malformed input and unsupported fields do not stop subsequent requests', async t => {
  const { call } = start(t, ['--enable-deepseek']);
  assert.equal((await call(complete('a', 'hi', ds))).error.code, 'NO_KEY');
  assert.equal((await call('{')).error.code, 'PARSE_ERROR');
  assert.equal((await call('x'.repeat(4 * 1024 * 1024 + 1))).error.code, 'TOO_LARGE');
  const unicodeId='请求-一';
  const raw='{"id":'+JSON.stringify(unicodeId)+',"method":"complete","params":{"data":"'+
    'x'.repeat(4*1024*1024)+'"}}';
  const oversized=await call(raw);
  assert.equal(oversized.id,unicodeId);
  assert.equal(oversized.error.code,'TOO_LARGE');
  assert.equal((await call('{"id":"crlf","method":"hello"}\r')).id,'crlf');
  const tooBig=await call({id:'oversize',method:'complete',params:{text:'x'.repeat(4194304)}});
  assert.equal(tooBig.id,'oversize');
  assert.equal(tooBig.error.code,'TOO_LARGE');
  for (const extra of [{ apiKey: 'offline-fixture' }, { tools: [] }, { messages: [] }, { timeoutMs: -1 }]) {
    const reply = await call(complete('b', 'hi', extra));
    assert.equal(reply.id, 'b');
    assert.equal(reply.error.code, 'INVALID_REQUEST');
  }
  assert.equal((await call(complete('c','hi',{provider:'faux'}))).error.code, 'INVALID_REQUEST');
  assert.equal((await call(hello)).result.protocolVersion, 1);
});

test('an oversized bridge response is replaced by a correlated error without poisoning the next frame',async t=>{
  const {call}=start(t,['--enable-deepseek'],true);
  const response=await call(complete('large-response','"'.repeat(1100000),ds));
  assert.equal(response.id,'large-response');
  assert.equal(response.error.code,'TOO_LARGE');
  assert.equal((await call(hello)).result.protocolVersion,1);
});

test('DeepSeek errors are distinct, redacted and not retried', async t => {
  const { call } = start(t, ['--enable-deepseek'], true);
  for (const [status, code, transport] of [
    ['401', 'AUTH_FAILED',{kind:'account',status:401,retryAfterMs:86400000,retryable:false}],
    ['402', 'INSUFFICIENT_BALANCE',{kind:'account',status:402,retryAfterMs:86400000,retryable:false}],
    ['429', 'RATE_LIMITED',{kind:'rate_limit',status:429,retryAfterMs:2000,retryable:true}],
    ['503', 'PROVIDER_ERROR',{kind:'overload',status:503,retryAfterMs:86400000,retryable:true}],
  ]) {
    const { error } = await call(complete(status, status, ds));
    assert.equal(error.code, code);
    assert.match(error.message, new RegExp('HTTP ' + status));
    assert.deepEqual(error.transport,transport);
  }
  const network=await call(complete('network','network-error',ds));
  assert.equal(network.error.code,'NETWORK_ERROR');
  // The real Pi/OpenAI-compatible adapter preserves the nested ECONNREFUSED
  // cause, so this is a confirmed pre-connect failure rather than generic text.
  assert.deepEqual(network.error.transport,{kind:'network',retryable:true});
  const interrupted=await call(complete('midstream','midstream-error',ds));
  assert.equal(interrupted.error.code,'PROVIDER_ERROR');
  assert.deepEqual(interrupted.error.transport,{kind:'interrupted',retryable:false});
  assert.doesNotMatch(JSON.stringify([network,interrupted]),/offline-fixture|connect refused|partial/);
  assert.equal(JSON.parse((await call(complete('recovered', 'ok'))).result.text).messages.at(-1).content, 'ok');
});

test('DeepSeek request mapping, independent contexts and usage', async t => {
  const { call } = start(t, ['--enable-deepseek'], true);
  const first = await call(complete('2', 'hi', {
    ...ds, reasoning: 'low', maxTokens: 32, system: 'isolated',
    messages: [{ role: 'assistant', content: 'earlier' }, { role: 'user', content: 'hi' }],
  }));
  const payload = JSON.parse(first.result.text);
  assert.deepEqual(payload.messages.map(m => m.role), ['system', 'assistant', 'user']);
  assert.equal(payload.reasoning_effort, 'low');
  assert.equal(payload.max_tokens, 32);
  assert.equal(payload.tools, undefined);
  assert.equal(first.result.usage.totalTokens, 9);
  const second = await call(complete('3', 'next', { ...ds, reasoning: 'none' }));
  const next = JSON.parse(second.result.text);
  assert.deepEqual(next.messages, [{ role: 'user', content: 'next' }]);
  assert.equal(next.thinking.type, 'disabled');
});

test('Pi distinguishes DeepSeek cache misses, hits, unavailable counters and missing usage', async t => {
  const { call } = start(t, ['--enable-deepseek'], true);
  const usage = async text => (await call(complete(text, text, ds))).result.usage;
  assert.deepEqual(await usage('cache-hit'), {
    input: 2, cacheRead: 6, cacheWrite: 0, output: 1, totalTokens: 9, cacheReported: true,
  });
  assert.equal((await usage('cache-miss')).cacheReported, true);
  assert.equal((await usage('ordinary')).cacheReported, false);
  assert.equal(await usage('no-usage'), undefined);
});

test('Pi OpenAI usage separates cache reads and writes without double-counting reasoning', async t => {
  const { call } = start(t, ['--enable-openai'], true);
  const response = await call(complete('o', 'text', { provider: 'openai', model:'gpt-6-luna' }));
  assert.deepEqual(response.result?.usage, {
    input: 30, cacheRead: 60, cacheWrite: 10, output: 15, reasoningTokens:7, totalTokens: 115, cacheReported: true,
  }, response.error?.code);
});

test('managed Pi completes out of order and cancellation targets just one active ID', {timeout:10000},async t=>{
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--import='+new URL('./offline-http.mjs',import.meta.url).href;
  let provider;
  try { provider = new PiProvider({deepseek:true,openai:false}); }
  finally { if(before===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=before; }
  t.after(()=>provider.close());
  const ask=(content,signal=AbortSignal.timeout(6000))=>provider.complete({
    role:'interest',system:'offline',content,timeoutMs:5000,signal,
  },ds);
  const first=new AbortController();
  const blocked=assert.rejects(ask('wait', first.signal),{code:'CANCELLED'});
  const replies=await Promise.all(['second','third','fourth'].map(text=>ask(text)));
  assert.deepEqual(replies.map(r=>JSON.parse(r.text).messages.at(-1).content),['second','third','fourth']);
  first.abort();
  await blocked;
  assert.equal(JSON.parse((await ask('next')).text).messages.at(-1).content,'next');
});

test('Pi bounds the initial connection separately from the full response timeout',async t=>{
  const {requestSchema}=await import('../../bin/bridge/protocol.js');
  const {call}=start(t,['--enable-deepseek'],true);
  assert.equal(requestSchema.parse(complete('default','test')).params.timeoutMs,60000);
  const frame=complete('connect','wait',{...ds,timeoutMs:5000,connectionTimeoutMs:40});
  const result=await call(frame);
  assert.equal(result.error.code,'TIMEOUT');
  assert.equal(result.error.transport.kind,'timeout');
  assert.equal(result.error.usage,undefined);
  assert.equal(requestSchema.safeParse(complete('bad','test',{...ds,connectionTimeoutMs:0})).success,false);
  const {createPi}=await import('../../bin/bridge/pi.js');
  const selection={...ds,ready:true,images:false,search:false,reasoning:'none'};
  const runtime={
    getModel:()=>({...selection,id:ds.model,api:'openai-completions',input:['text']}),
    async completeSimple(_model,_context,opts){
      opts.onResponse({status:200,headers:{}});
      await new Promise(resolve=>setTimeout(resolve,80));
      assert.equal(opts.signal.aborted,false);
      return {stopReason:'stop',content:[{type:'text',text:'ok'}],usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2}};
    },
  };
  const pi=createPi({deepseek:false,openai:false},undefined,{selection,runtime});
  assert.equal((await pi.complete(frame.params,AbortSignal.timeout(1000))).text,'ok');
});

test('busy, cancellation, timeout and EOF drain', async t => {
  const { send, read, call, end } = start(t, ['--enable-deepseek'], true);
  send(complete('1', 'wait', ds));
  assert.equal((await call(complete('2', 'ignored'))).error.code, 'BUSY');
  assert.equal((await call({ id: '3', method: 'cancel', params: { id: '1' } })).result.accepted, true);
  const cancelled=(await read()).error;
  assert.equal(cancelled.code, 'CANCELLED');
  assert.deepEqual(cancelled.transport,{kind:'interrupted',retryable:false});
  const timeout=(await call(complete('4', 'wait', { ...ds, timeoutMs: 80 }))).error;
  assert.equal(timeout.code, 'TIMEOUT');
  assert.deepEqual(timeout.transport,{kind:'timeout',retryable:false});
  send(complete('5', 'after'));
  end();
  assert.equal(JSON.parse((await read()).result.text).messages.at(-1).content, 'after');
});

test('local key checker uses the shared Pi adapter only when explicitly requested', () => {
  const run = (...args) => execFileSync(process.execPath,
    ['--import', './src/tests/offline-http.mjs', 'bin/bridge/check-deepseek.mjs', ...args],
    { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.doesNotMatch(run(), /Pi 调用/);
  const result = run('--pi');
  assert.match(result, /Pi 调用 deepseek-flash 成功/);
  assert.doesNotMatch(result, /offline-fixture/);
});

test('C++ host reuses the bridge over POSIX pipes', {
  skip: process.platform !== 'linux' || process.env.POT_TEST_CPP !== '1',
}, () => {
  execFileSync('g++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-pedantic',
    'src/native/bridge_smoke.cpp', '-o', 'bin/bridge-smoke'], { cwd: root });
  const stdout = execFileSync('bin/bridge-smoke', { cwd: root, encoding: 'utf8', timeout: 10000 });
  const replies = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(reply => reply.id), ['1', '2', '3']);
  assert.equal(replies[0].result.protocolVersion, 1);
  assert.ok(replies[1].result.some(m => m.id === ds.model));
  assert.ok(replies[2].result.some(m => m.id === 'gpt-6-luna'));
});

test('a long gate timeline survives JSONL and the SDK beyond the former 65536 character limit', async t => {
  const { call } = start(t, ['--enable-deepseek'], true);
  const data = JSON.stringify({messages:[{id:'a',text:'咖啡'.repeat(40000)}],kind:'batch',triggerIds:['a']});
  const result = await call(complete('long',data,{...ds,system:'判断是否适合'}));
  assert.equal(JSON.parse(result.result.text).reply,true);
  assert.equal(result.result.usage.totalTokens,9);
});

test('JSONL carries a group gate with an input larger than 1 MiB', async t=>{
  const {call}=start(t,['--enable-deepseek'],true);
  const content=JSON.stringify({messages:[{id:'1',text:' word'.repeat(215000)}],kind:'batch',triggerIds:['1']});
  assert.ok(Buffer.byteLength(content)>1024*1024);
  const result=await call(complete('large',content,{...ds, system:'判断是否适合'}));
  assert.equal(JSON.parse(result.result.text).reply,true);
});

test('real Pi SDK maps a native timer tool call over JSONL without using network or executing it in the child',async t=>{
  const pi=start(t,['--enable-deepseek'],true);
  const params={role:'main',tools:timers('initial').specs};
  const frame=await pi.call(complete('timer','schedule-tool-fixture',params));
  assert.equal(frame.error,undefined);
  assert.equal(frame.result.stopReason,'toolUse');
  assert.equal(frame.result.text,undefined);
  assert.deepEqual(frame.result.toolCall,{name:'schedule_create',arguments:{
    source:0,kind:'reminder',when:{at:'2030-04-19 07:00'},text:'该浇花啦',
  }});
  const wrong=await pi.call(complete('timer-wrong','schedule-tool-fixture',{...params,role:'interest'}));
  assert.equal(wrong.error.code,'DISABLED');
});

test('Codex sees only its scheduling phase, and invalid or multiple calls cannot sneak in a second action',async()=>{
  const {createPi}=await import('../../bin/bridge/pi.js');
  const target={provider:'openai-codex',model:'gpt-6-luna',reasoning:'none'};
  const seen=[];
  const call={type:'toolCall',name:'schedule_cancel',id:'call1',arguments:{source:0,id:'a010203040'}};
  let content=[call];
  const runtime={
    getModel:(provider,id)=>({provider,id,reasoning:false,input:['text'],api:'openai-codex-responses'}),
    async completeSimple(model,context){
      seen.push(context.tools.map(t=>t.name));
      return {stopReason:'toolUse',content,usage:{input:10,output:3,totalTokens:13}};
    },
  };
  const pi=createPi({deepseek:false,openai:false},undefined,{runtime,selection:{...target,ready:true,images:true,search:false}});
  const run=async phase=>{
    const turn=timers(phase);
    const result=await pi.complete({...target,role:'main',tools:turn.specs,
      messages:[{role:'user',content:'test'}]},new AbortController().signal);
    return turn.bind(result.toolCall);
  };
  await assert.rejects(run('initial'),{code:'INVALID_MAIN_SCHEMA'});
  assert.deepEqual(seen[0],['schedule_create','schedule_list']);
  assert.throws(()=>timers('cancel','').bind(call),{code:'INVALID_MAIN_SCHEMA'});
  const result=await run('cancel');
  assert.equal(result.name,'schedule_cancel');
  assert.deepEqual(seen.at(-1),['schedule_cancel']);
  for(const bad of [[call,call],[{...call,argumentsError:'bad'}],
    [{...call,arguments:{...call.arguments,action:'update'}}],[{...call,arguments:{...call.arguments,userId:'other'}}]]){
    content=bad;
    await assert.rejects(run('cancel'),{code:'INVALID_MAIN_SCHEMA'});
  }
});

test('a bridge with an image cache advertises projection features in hello',async t=>{
  const dir=mkdtempSync(root+'tmp/bridge-vision-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {call}=start(t,['--enable-deepseek','--image-cache',dir]);
  const result=(await call(hello)).result;
  assert.equal(result.protocolVersion,1);
  assert.deepEqual(result.capabilities,['connectionTimeoutMs','previewEdge','region']);
});
