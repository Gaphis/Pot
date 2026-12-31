import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadConfig} from '../../bin/harness/config.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {Harness} from '../../bin/harness/harness.js';
import {taskCatalog} from '../../bin/harness/tasks/catalog.js';
import {toolLoop} from '../../bin/harness/tasks/tool-loop.js';
import {requestSchema} from '../../bin/bridge/protocol.js';
import {answer,gate} from './role-fixtures.mjs';
import {offlineCodex} from './codex-fixture.mjs';
import {tool} from './tool-fixtures.mjs';

const groupId='qq:123:group:a';
const cfg=()=>({...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0});
const message=(id,userId='alice',group=groupId)=>({groupId:group,id,userId,mentionedBot:true,text:'查一查今天的天气 '+id});
const taskCall=()=>tool('delegate_task',{type:'weather',goal:'获取天气',acknowledgement:'我去查天气'});
const ask=(host,id,user,group)=>host.receive(message(id,user,group),undefined,{reference:'ref_'+id});
const spec={name:'op_0',description:'private',parameters:{type:'object',properties:{q:{type:'string'}}}};
function local(t,reuse=true) {
  const dir=mkdtempSync(join(tmpdir(),'pot-mcp-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'calls');
  const events=()=>existsSync(file)?readFileSync(file,'utf8').trim().split('\n').map(s=>JSON.parse(s)):[];
  const connection={transport:'stdio',command:process.execPath,
    args:[fileURLToPath(new URL('./task-mcp-fixture.mjs',import.meta.url)),file]};
  const raw={types:{weather:{enabled:true,provider:'mcp',description:'公开天气',reuse,
    options:{connection,tools:['lookup','details']}}}};
  return {events,raw,types:taskCatalog(raw)};
}

test('Main chooses only a type. A confirmed receipt precedes discovery, two private MCP calls and a quoted final reply',async t=>{
  const {events,types}=local(t);
  const config=cfg(),sent=[],main=[],worker=[];
  const receipt=Promise.withResolvers(),started=Promise.withResolvers();
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if (req.role==='interest') return gate(true,'直接请求',false,10);
    const data=JSON.parse(req.content);
    if (req.role==='task') {
      worker.push(req);
      return !req.taskSteps.length ? tool('op_0',{q:'first'}) :
        req.taskSteps.length===1 ? tool('op_1',{q:JSON.parse(req.taskSteps[0].text).answer}) :
        {text:'天气已核实'};
    }
    main.push(req);
    return data.toolFeedback ? answer('核实过了') : taskCall();
  }}});
  const host=new Harness(config,{models,taskTypes:types,output:{async send(reply){
    sent.push(reply);
    if (sent.length===1) {started.resolve();await receipt.promise;}
  }}});
  t.after(async()=>{receipt.resolve();await host.stop();});
  process.env.POT_MCP_TEST_PRIVATE='private';
  t.after(()=>delete process.env.POT_MCP_TEST_PRIVATE);
  ask(host,'1');
  await started.promise;
  assert.deepEqual(events(),[]);
  assert.equal(worker.length,0);
  receipt.resolve();
  await host.flush();
  assert.deepEqual(sent.map(r=>[r.sequence,r.reference,r.segments[0].text]),
    [[1,'ref_1','我去查天气'],[2,'ref_1','核实过了']]);
  assert.deepEqual(events().filter(e=>e.method==='tools/call').map(e=>[e.params.name,e.params.arguments.q]),
    [['lookup','first'],['details','row-9']]);
  assert.equal(events()[0].inherited,false);
  assert.equal(worker.length,3);
  assert.equal(JSON.parse(worker[0].content).original,message('1').text);
  assert.deepEqual(worker[0].tools.map(t=>t.name),['op_0','op_1']);
  assert.doesNotMatch(JSON.stringify(worker),/private_admin|alice|qq:123/);
  assert.deepEqual(JSON.parse(main[0].content).taskTypes,[{id:'weather',description:'公开天气'}]);
  assert.match(main[1].content,/天气已核实/);
  assert.doesNotMatch(JSON.stringify(main),/SCHEMA_ONLY_IN_TASK|private_admin|row-9|op_0|task-mcp-fixture/);
  assert.equal(main[1].tools,undefined);
  for (const [id,user,room] of [['2','alice',groupId],['3','bob',groupId],['4','alice','qq:123:group:b']]) {
    ask(host,id,user,room);await host.flush();
  }
  assert.equal(events().filter(e=>e.boot).length,3);
  assert.equal(events().filter(e=>e.method==='tools/list').length,3);
  assert.equal(worker[3].cacheSessionId,worker[0].cacheSessionId);
  assert.equal(JSON.parse(worker[3].content).previous,'天气已核实');
  assert.equal(JSON.parse(worker[6].content).previous,undefined);
  assert.equal(JSON.parse(worker[9].content).previous,undefined);
  config.tools.reuse['task.weather']=false;
  ask(host,'5');await host.flush();
  assert.notEqual(worker[12].cacheSessionId,worker[0].cacheSessionId);
  assert.equal(JSON.parse(worker[12].content).previous,undefined);
});

test('MCP is optional. Local schema, configuration, and per-room policy stop unsafe dispatch',async t=>{
  const {raw,types,events}=local(t,false);
  const connection=raw.types.weather.options.connection;
  assert.deepEqual(taskCatalog({types:{}}),[]);
  assert.throws(()=>taskCatalog({types:{a:{...raw.types.weather,provider:'unknown'}}}));
  connection.command='relative';
  assert.throws(()=>taskCatalog(raw));
  const config=cfg(),calls=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if (req.role==='interest') return gate(true,'直接请求',false,9);
    calls.push(req);
    if (req.role==='task') return tool('op_0',{q:5});
    return req.tools?.some(s=>s.name==='delegate_task') ? taskCall() : answer('普通回复');
  }}});
  const host=new Harness(config,{models,taskTypes:types,output:{async send(){}}});
  t.after(()=>host.stop());
  config.tools.byGroup[groupId]={deny:['task.weather']};
  ask(host,'denied');await host.flush();
  assert.doesNotMatch(JSON.stringify(calls),/公开天气|delegate_task/);
  assert.deepEqual(events(),[]);
  delete config.tools.byGroup[groupId];
  ask(host,'invalid');await host.flush();
  assert.ok(events().some(e=>e.method==='tools/list'));
  assert.equal(events().filter(e=>e.method==='tools/call').length,0);
});

test('an external catalog can be replaced without changing the Main tool. Large catalogs load only selected schemas',async()=>{
  const entries=Array.from({length:50},(_,i)=>({
    spec:{...spec,name:'op_'+i},accepts:()=>true,async invoke(){return {data:'answer'};},
  }));
  const [type]=taskCatalog({types:{a:{enabled:true,provider:'example',description:'other',options:{}}}},
    [{id:'example',tasks:()=>({open:async()=>({discover:async()=>entries,close:async()=>{}})})}]);
  const offers=[];
  const result=await toolLoop({taskStep:async r=>{
    offers.push(r.tools?.map(s=>s.name));
    return offers.length===1 ? tool('select_tools',{names:['op_35']}) :
      offers.length===2 ? tool('op_35',{q:'x'}) : {text:'done'};
  }},'id',{goal:'query',type:type.id,original:'request'},undefined,entries,1,AbortSignal.timeout(1000),()=>{},()=>{});
  assert.equal(result,'done');
  assert.deepEqual(offers,[['select_tools'],['select_tools','op_35'],undefined]);
});

test('the real Pi bridge replays a native tool call and result only in an isolated task role',async t=>{
  const {provider,selection,requests}=await offlineCodex(t);
  const router=new ModelRouter(cfg(),'deepseek',{'openai-codex':provider},undefined,selection);
  const task={signal:AbortSignal.timeout(10000),system:'fixture',content:'task-loop-fixture',tools:[spec]};
  const initial=await router.taskStep(task,()=>{});
  assert.equal(initial.toolCall.name,'op_0');
  const step={...initial.toolCall,id:initial.callId,text:'controlled result',isError:false};
  const final=await router.taskStep({...task,taskSteps:[step]},()=>{});
  assert.match(final.text,/ok/);
  assert.deepEqual(requests().at(-1).taskTrace,['function_call','function_call_output']);
  assert.equal(requestSchema.safeParse({id:'1',method:'complete',params:{
    provider:'deepseek',model:'x',role:'main',messages:[{role:'user',content:'x'}],taskSteps:[step]}}).success,false);
});

test('Streamable HTTP discovers only approved tools, validates structured output and never follows redirects',async t=>{
  const {createServer}=await import('node:http');
  const {once}=await import('node:events');
  let redirect=false,wrong=false,plain=false;
  let response;
  const paths=[];
  const server=createServer(async (req,res)=>{
    paths.push(req.url);
    if (redirect) { res.writeHead(302,{location:'/elsewhere'});res.end();return; }
    if (req.method!=='POST') {res.writeHead(405);res.end();return;}
    let body='';
    for await (const chunk of req) body+=chunk;
    const {method,id,params}=JSON.parse(body);
    if (id===undefined) {res.writeHead(202);res.end();return;}
    const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local',version:'1'}}:
      method==='tools/list'?{tools:[{name:'one',inputSchema:{type:'object'},
        outputSchema:plain ? undefined : {type:'object',required:['answer'],properties:{answer:{type:'number'}}}}]}:
        response ?? {content:[],structuredContent:{answer:wrong?'x':42}};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const connection={transport:'http',url:'http://127.0.0.1:'+server.address().port+'/mcp'};
  const [type]=taskCatalog({types:{local:{description:'local',provider:'mcp',enabled:true,options:{connection,tools:['one']}}}});
  const signal=AbortSignal.timeout(5000);
  const client=await type.source.open(signal);
  const [first]=await client.discover(signal);
  assert.deepEqual(await first.invoke({},signal,()=>{}),{data:{answer:42}});
  wrong=true;
  await assert.rejects(first.invoke({},signal,()=>{}),{code:'TASK_PROVIDER'});
  response={content:[]};
  await assert.rejects(first.invoke({},signal,()=>{}),{code:'TASK_PROVIDER'});
  plain=true;
  const [second]=await client.discover(signal,{reuseCatalog:false});
  for (const content of [[],[{type:'text',text:''}],[{type:'text',text:'  '}]]) {
    response={content};
    const result=await second.invoke({},signal,()=>{});
    assert.match(result.data,/未返回文本/);
    assert.ok(!result.isError);
  }
  response={structuredContent:''};
  assert.match((await second.invoke({},signal,()=>{})).data,/未返回文本/);
  for (const invalid of [{},{content:[{type:'text'}]},{content:[{type:'image',data:'hidden'}]},
    {content:[],isError:'false'}]) {
    response=invalid;
    await assert.rejects(second.invoke({},signal,()=>{}));
  }
  response={isError:true};
  assert.equal((await second.invoke({},signal,()=>{})).isError,true);
  await client.close();
  redirect=true;
  await assert.rejects(type.source.open(signal));
  assert.ok(paths.every(p=>p==='/mcp'));
});

test('same-room chat stays live while a task waits; cancellation or revocation cannot post its result',async t=>{
  for (const mode of ['cancel','withdraw','permission']) {
    const start=Promise.withResolvers(),finish=Promise.withResolvers();
    const config=cfg(),sent=[];
    const types=[{id:'weather',description:'weather',provider:'example',reuse:true,idleMinutes:1,maxSteps:2,timeoutMs:5000,
      source:{open:async()=>({close:async()=>{},discover:async()=>[{spec,accepts:()=>true,
        invoke:async(args,signal)=>{start.resolve(signal);await finish.promise;return {data:'do not disclose'};}}]})}}];
    const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
      if(req.role==='interest') return gate(true,'直接请求',false,10);
      if(req.role==='task') return tool('op_0',{q:'request'});
      return JSON.parse(req.content).triggerIds.at(-1)==='source'?taskCall():answer('另一条消息');
    }}});
    const {TaskLedger}=await import('../../bin/harness/tasks/ledger.js');
    const dir=mkdtempSync(join(tmpdir(),'pot-task-cancel-'));
    const ledger=new TaskLedger(join(dir,'ledger.sqlite'));
    const host=new Harness(config,{models,taskTypes:types,ledger,output:{async send(r){sent.push(r);}}});
    t.after(async()=>{finish.resolve();await host.stop();ledger.close();rmSync(dir,{recursive:true,force:true});});
    ask(host,'source');
    const signal=await start.promise;
    ask(host,'other','bob');
    await host.scheduler.idle();
    assert.equal(sent.at(-1).segments[0].text,'另一条消息');
    const [job]=ledger.list(message('source'));
    assert.equal(host.delegations.cancel(message('other','bob'),job.id),false);
    if(mode==='cancel')assert.ok(host.delegations.cancel(message('source'),job.id));
    if(mode==='withdraw')host.withdraw(groupId,'source','alice');
    if(mode==='permission')config.tools.disabled.push('task.weather');
    finish.resolve();
    await host.flush();
    if(mode!=='permission') assert.ok(signal.aborted);
    assert.equal(sent.length,2);
    if (mode==='withdraw') assert.deepEqual(ledger.list(message('source')),[]);
  }
});

test('an expired QQ result goes proactive once, persists only encrypted fallback, and the original requester can reclaim it',async t=>{
  const {TaskLedger}=await import('../../bin/harness/tasks/ledger.js');
  const {ModelContexts}=await import('../../bin/admin/model-contexts.js');
  const {randomBytes}=await import('node:crypto');
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const dir=mkdtempSync(join(tmpdir(),'pot-task-results-'));
  const contexts=new ModelContexts(dir,7);
  contexts.key=randomBytes(32); // synthetic machine key
  const path=join(dir,'tasks.sqlite'),config=cfg();
  let ledger=new TaskLedger(path,contexts);
  const types=local(t,false).types;
  const sent=[];
  let count=0;
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest') return gate(true,'直接请求',false,10);
    if(req.role==='task') {
      if(!req.taskSteps.length) { count++;t.mock.timers.tick(300001);return tool('op_0',{q:'test'}); }
      return {text:'summary'};
    }
    const data=JSON.parse(req.content);
    if (data.toolFeedback) return answer('sealed test result');
    if (data.triggerIds.at(-1)==='request') return taskCall();
    return data.taskRecords?.length ? tool('task_control',{action:'result',index:0}) : answer('没有记录');
  }}});
  const build=()=>new Harness(config,{models,ledger,taskTypes:types,output:{async send(r){
    sent.push(r);
    if (r.proactive) throw Error('unknown outcome');
  }}});
  let host=build();
  t.after(async()=>{await host.stop();ledger.close();rmSync(dir,{recursive:true,force:true});});
  host.receive({...message('request'),timestamp:Date.now()},undefined,{reference:'ref'});
  await host.flush();
  assert.equal(sent.length,2);
  assert.equal(sent[1].proactive,true);
  assert.equal(sent[1].reference,undefined);
  assert.equal(sent[1].replyToId,undefined);
  assert.equal(ledger.list(message('request'))[0].delivery,'unconfirmed');
  await host.stop();ledger.close();
  assert.ok(!readFileSync(path).includes('sealed test result'));
  ledger=new TaskLedger(path,contexts);
  host=build();
  ask(host,'other','bob');await host.flush();
  assert.equal(sent.at(-1).segments[0].text,'没有记录');
  ask(host,'retrieve');await host.flush();
  assert.equal(sent.at(-1).segments[0].text,'sealed test result');
  assert.deepEqual(ledger.list(message('request')),[]);
  assert.equal(count,1);
});

test('per-tool reuse can turn off the existing WebFetch session without affecting Main',async t=>{
  const {Research}=await import('../../bin/admin/session/research.js');
  const {WebAgent}=await import('../../bin/harness/web.js');
  const config=cfg(),requests=[],summaries=[];
  let searches=0,fetches=0;
  const url='https://example.org/guide';
  const models=new ModelRouter(config,'deepseek',{deepseek:{
    async search(){searches++;return [{url,title:'guide'}];},
    async webFetch(){fetches++;return {url,title:'guide',content:'verified text',truncated:false};},
    async complete(req){
      if (req.role==='interest') return gate(true,'直接请求',false,10);
      if (req.role==='web') {summaries.push(req.cacheSessionId);return {text:'summary [1]'};}
      requests.push(req.cacheSessionId);
      return JSON.parse(req.content).web?answer('ok'):tool('web_research',{prompt:'node docs'});
    }}});
  const agent=new WebAgent(scope=>models.researchTools(scope));
  const web=new Research({record(){}},models,agent);
  const host=new Harness(config,{models,...web.forSession(true,()=>true),output:{async send(){}}});
  t.after(()=>host.stop());
  for (let i=0;i<4;i++) {
    if (i===2) config.tools.reuse.web_research=false;
    ask(host,'m'+i);await host.flush();
  }
  assert.equal(requests.length,8);
  assert.equal(new Set([requests[0],requests[2],requests[4],requests[6]]).size,1);
  assert.equal(requests[1],requests[3]);
  assert.equal(requests[5],requests[7]);
  assert.deepEqual([searches,fetches,summaries.length],[4,4,4]);
  assert.equal(summaries[0],summaries[1]);
  assert.notEqual(summaries[2],summaries[3]);
});

test('local configuration stays out of the control snapshot and tool reuse survives reload',async t=>{
  const {ToolSettings}=await import('../../bin/admin/tool-settings.js');
  const {mainTools}=await import('../../bin/harness/main-tools.js');
  const {writeFileSync}=await import('node:fs');
  const {types}=local(t);
  const dir=mkdtempSync(join(tmpdir(),'pot-agent-settings-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config=cfg(),file=join(dir,'harness.json');
  writeFileSync(file,JSON.stringify({tools:config.tools}));
  const settings=new ToolSettings(config.tools,file,()=>[],()=>({}),mainTools,()=> 'test/main',types,()=> 'test/worker');
  const first=settings.snapshot();
  assert.equal(first.reuse.web_research,true);
  assert.equal(first.reuse.schedule_create,false);
  assert.equal(first.reuse['task.weather'],true);
  assert.doesNotMatch(JSON.stringify(first),/fixture\.mjs|node_modules|command|args|\/tmp\/pot-mcp/);
  settings.save({version:first.version,disabled:[],reuse:{web_research:false,'task.weather':false}});
  assert.equal(settings.snapshot().reuse.web_research,false);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).tools.reuse['task.weather'],false);
  assert.throws(()=>settings.save({version:first.version,disabled:[],reuse:{draw:false}}));
  assert.throws(()=>settings.save({version:settings.snapshot().version,disabled:[],reuse:{unknown:true}}));
  const flags={catalog:true,session:false,summary:false},version=settings.snapshot().version;
  assert.throws(()=>settings.save({version,disabled:[],taskReuse:{'task.other':flags}}));
  assert.throws(()=>settings.save({version,disabled:[],taskReuse:{'task.weather':flags},group:'0'.repeat(64)}));
  settings.save({version,disabled:[],taskReuse:{'task.weather':flags},reuse:{'task.weather':true}});
  assert.deepEqual(settings.snapshot().taskTypes[0].reuse,flags);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).tools.taskReuse['task.weather'],flags);
});

test('interrupted work is not replayed, revocation removes dependent results and repeated calls are stopped',async t=>{
  const {TaskLedger}=await import('../../bin/harness/tasks/ledger.js');
  const {sourceKey}=await import('../../bin/shared/storage.js');
  const dir=mkdtempSync(join(tmpdir(),'pot-task-journal-'));
  const path=join(dir,'test.sqlite');
  let ledger=new TaskLedger(path);
  t.after(()=>{ledger.close();rmSync(dir,{recursive:true,force:true});});
  const m=message('s');
  const id=ledger.begin(m,'task.weather',['s']);
  ledger.mark(id,'running');
  ledger.link(id,[sourceKey(groupId,'previous')]);
  ledger.close();
  ledger=new TaskLedger(path);
  assert.equal(ledger.list(m)[0].state,'interrupted');
  assert.ok(ledger.revoke(groupId,[sourceKey(groupId,'previous')]));
  assert.deepEqual(ledger.list(m),[]);
  let calls=0;
  await assert.rejects(toolLoop({taskStep:async()=>tool('op_0',{q:'again'})},'id',
    {goal:'q',original:'q',type:'a'},undefined,[{spec,accepts:()=>true,invoke:async()=>{
      calls++;return {data:'ok'};
    }}],4,AbortSignal.timeout(1000),()=>{},()=>{}),{code:'TASK_REPEAT'});
  assert.equal(calls,1);
});

test('MCP failure notices distinguish rejected requests from unconfirmed calls and stay out of summaries',async t=>{
  const {raw,events}=local(t);
  raw.types.weather.options.connection.args.push('errors');
  const config=cfg(),sent=[],worker=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if (req.role==='interest') return gate(true,'直接请求',false,10);
    if (req.role==='task') {
      worker.push(req);
      return req.taskSteps.length ? {text:'made-up success'} : tool('op_0',{q:sent.length===1?'rejected':'broken'});
    }
    assert.ok(!JSON.parse(req.content).toolFeedback);
    return taskCall();
  }}});
  const host=new Harness(config,{models,taskTypes:taskCatalog(raw),output:{async send(reply){
    sent.push(reply.segments[0].text);
  }}});
  t.after(()=>host.stop());
  ask(host,'1');await host.flush();
  ask(host,'2');await host.flush();
  assert.equal(sent.length,4);
  assert.match(sent[1],/核对.*条件/);
  assert.match(sent[3],/无法确认.*停止/);
  assert.doesNotMatch(JSON.stringify([sent,worker]),/private-diagnostics|made-up success|稍后再试/);
  assert.equal(events().filter(e=>e.method==='tools/call').length,2);
  assert.equal(worker.length,3);
});

test('MCP ignores stale discovery, isolates a malformed schema and redacts tool errors over real stdio',async t=>{
  const {raw}=local(t);
  raw.types.weather.options.connection.args.push('revision');
  const [type]=taskCatalog(raw);
  const signal=AbortSignal.timeout(6000);
  const conn=await type.source.open(signal);
  t.after(()=>conn.close());
  await assert.rejects(conn.discover(signal),{code:'TOOL_POLICY_CHANGED'});
  const fresh=await conn.discover(signal);
  assert.deepEqual(fresh.map(tool=>tool.spec.name),['op_0']);
  const result=await fresh[0].invoke({q:'first'},signal,()=>{});
  assert.equal(result.isError,true);
  assert.match(result.data,/核对参数/);
  assert.doesNotMatch(result.data,/example|private|employee|local|work\.csv|invalid request/);
});

test('bad MCP list siblings are filtered before SDK validation without granting ambiguous duplicates',async t=>{
  const {raw,events}=local(t);
  raw.types.weather.options.connection.args.push('broken-page');
  raw.types.weather.options.tools.push('broken');
  const [type]=taskCatalog(raw);
  const signal=AbortSignal.timeout(6000);
  const client=await type.source.open(signal);
  t.after(()=>client.close());
  const catalog=await client.discover(signal);
  assert.deepEqual(catalog.map(item=>item.spec.name),['op_0']);
  assert.equal((await catalog[0].invoke({q:'test'},signal,()=>{})).data.answer,'row-9');
  assert.deepEqual(events().filter(e=>e.method==='tools/call').map(e=>e.params.name),['lookup']);
});


test('a live MCP connection can refresh its catalog independently of the model session and previous summary',async t=>{
  const {TaskAgents}=await import('../../bin/harness/tasks/agent.js');
  const {taskLimits}=await import('../../bin/harness/tasks/limits.js');
  const {types,events}=local(t);
  const policy=cfg().tools,seen=[];
  const flags=(catalog,session,summary)=>{policy.taskReuse={'task.weather':{catalog,session,summary}};};
  flags(false,false,true);
  const agents=new TaskAgents(policy,{roleReady:()=>true,mainModelKey:'main',taskModelKey:'worker',
    taskStep:async req=>{
      if(req.taskSteps.length)return {text:'previous answer'};
      seen.push([req.cacheSessionId,JSON.parse(req.content).previous]);
      return tool('op_0',{q:'city'});
    }},types,{},taskLimits.parse({reuseTurns:2}));
  t.after(async()=>{agents.clear(()=>true);await agents.closed();});
  const run=id=>agents.run('task.weather',message(id),AbortSignal.timeout(5000),
    (signal,exec)=>exec.perform({type:'weather',original:'request',goal:'weather'},[id],signal,()=>{},()=>true));
  await run('1');await run('2');await run('3');
  assert.deepEqual(seen.map(row=>row[1]),[undefined,'previous answer',undefined]);
  assert.equal(new Set(seen.map(row=>row[0])).size,3);
  assert.equal(events().filter(e=>e.boot).length,1);
  assert.equal(events().filter(e=>e.method==='tools/list').length,3);
  flags(true,true,false);
  agents.refresh();
  await run('4');await run('5');
  assert.equal(seen[3][0],seen[4][0]);
  assert.deepEqual(seen.slice(3).map(row=>row[1]),[undefined,undefined]);
  assert.equal(events().filter(e=>e.boot).length,2);
  assert.equal(events().filter(e=>e.method==='tools/list').length,4);
});

test('a busy MCP generation stays retired when reuse is disabled and re-enabled before completion',async t=>{
  const {ToolSettings}=await import('../../bin/admin/tool-settings.js');
  const {TaskAgents}=await import('../../bin/harness/tasks/agent.js');
  const {writeFileSync}=await import('node:fs');
  const {types,events}=local(t);
  const base=mkdtempSync(join(tmpdir(),'pot-task-live-policy-'));
  const file=join(base,'harness.json'),config=cfg(),sessions=[];
  writeFileSync(file,JSON.stringify({tools:config.tools}));
  const agents=new TaskAgents(config.tools,{roleReady:()=>true,mainModelKey:'main',taskModelKey:'task'},types,{});
  const settings=new ToolSettings(config.tools,file,()=>[],()=>({}),undefined,()=> 'test/main',
    types,()=> 'test/worker',()=>agents.refresh());
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const run=id=>agents.run('task.weather',message(id),AbortSignal.timeout(6000),async(signal,exec)=>{
    sessions.push(exec.session);
    started.resolve();
    await release.promise;
    signal.throwIfAborted();
  });
  t.after(async()=>{release.resolve();agents.clear(()=>true);await agents.closed();rmSync(base,{recursive:true,force:true});});
  const first=run('first');
  await started.promise;
  for(const enabled of [false,true])
    settings.save({version:settings.snapshot().version,disabled:[],reuse:{'task.weather':enabled}});
  release.resolve();
  await first;
  await agents.closed();
  assert.equal(agents.connections,0);
  await run('second');
  assert.equal(events().filter(e=>e.boot).length,2);
  assert.ok(sessions.every(Boolean));
  assert.notEqual(sessions[0],sessions[1]);
});

test('long task results retain the exact outbound Unicode text across reopen and once-only recovery',async t=>{
  const {TaskLedger}=await import('../../bin/harness/tasks/ledger.js');
  const {ModelContexts}=await import('../../bin/admin/model-contexts.js');
  const {randomBytes}=await import('node:crypto');
  const {maxResultBytes}=await import('../../bin/harness/tasks/result.js');
  const dir=mkdtempSync(join(tmpdir(),'pot-extended-results-')),config=cfg();
  const contexts=new ModelContexts(dir,7);
  contexts.key=randomBytes(32);
  const path=join(dir,'tasks.sqlite'),types=local(t,true).types;
  let issued,host,ledger;
  const sent=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return gate(true,'直接请求',false,10);
    if(req.role==='task')return req.taskSteps.length?{text:'summary'}:tool('op_0',{q:'test'});
    const data=JSON.parse(req.content);
    if(data.toolFeedback)return answer(issued);
    if(data.taskRecords?.length)return tool('task_control',{action:'result',index:0});
    return taskCall();
  }}});
  const open=()=>{
    ledger=new TaskLedger(path,contexts);
    host=new Harness(config,{models,ledger,taskTypes:types,output:{async send(r){
      sent.push(r);
      if(r.sequence===2)throw Error('delivery unknown');
    }}});
  };
  const close=async()=>{await host.stop();ledger.close();};
  t.after(async()=>{await close();rmSync(dir,{recursive:true,force:true});});
  open();
  for(const [i,value] of ['回'.repeat(4096),'答'.repeat(4097),'🐾'.repeat(maxResultBytes/4),'🐾'.repeat(maxResultBytes/4+1)].entries()){
    issued=value;
    ask(host,'send'+i);await host.flush();
    const delivery=sent.at(-1);
    assert.equal(delivery.sequence,2);
    const body=delivery.segments[0].text;
    if(Buffer.byteLength(value)<=maxResultBytes)assert.equal(body,value);
    else {
      assert.ok(Buffer.byteLength(body)<=maxResultBytes);
      assert.ok(body.isWellFormed());
      assert.match(body,/已截短/);
    }
    await close();open();
    const [ticket]=ledger.list(message('recover'));
    assert.equal(ticket.available,true);
    assert.equal(ledger.read(message('recover'),ticket.id),body);
    ask(host,'claim'+i);await host.flush();
    assert.equal(sent.at(-1).segments[0].text,body);
    assert.equal(ledger.list(message('recover')).length,0);
  }
});

test('more than eight newer tickets cannot hide a recoverable result or an older page from its owner',async t=>{
  const {TaskLedger}=await import('../../bin/harness/tasks/ledger.js');
  const {ModelContexts}=await import('../../bin/admin/model-contexts.js');
  const {randomBytes}=await import('node:crypto');
  const dir=mkdtempSync(join(tmpdir(),'pot-results-page-'));
  const contexts=new ModelContexts(dir,7);
  contexts.key=randomBytes(32);
  const ledger=new TaskLedger(join(dir,'tasks.sqlite'),contexts),config=cfg(),sent=[],inputs=[],types=local(t).types;
  const candidate=message('origin');
  const save=(i,name='task.weather')=>{
    const id=ledger.begin(candidate,name,['request'+i]);
    assert.ok(ledger.beforeSend(id,'safe result '+i));
    ledger.mark(id,'unconfirmed');
    return id;
  };
  save(0);
  for(let i=1;i<=8;i++)ledger.begin(candidate,'web_research',['other'+i]);
  for(let i=0;i<9;i++)save('denied'+i,'task.hidden');
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return gate(true,'直接请求',false,10);
    const data=JSON.parse(req.content);
    inputs.push(data);
    const which=data.triggerIds.at(-1);
    if(data.toolFeedback)return answer('listed');
    if(which==='page')return tool('task_control',{action:'list',index:8});
    return tool('task_control',{action:'result',index:which==='old'?8:0});
  }}});
  const host=new Harness(config,{models,ledger,taskTypes:types,output:{send:async r=>{sent.push(r.segments[0].text);}}});
  t.after(async()=>{await host.stop();ledger.close();rmSync(dir,{recursive:true,force:true});});
  ask(host,'first');await host.flush();
  assert.equal(sent.at(-1),'safe result 0');
  assert.equal(inputs[0].taskRecords.length,8);
  assert.equal(inputs[0].taskRecords[0].available,true);
  const ids=Array.from({length:9},(_,i)=>save(i+1));
  ask(host,'page');await host.flush();
  const lines=sent.at(-1).split('\n');
  assert.equal(lines.length,9);
  assert.match(lines[1],/^9\. 公开天气 · 可补领/);
  for (let i=2;i<lines.length;i++) assert.ok(lines[i].startsWith((i+8)+'. 联网检索 · 接单中'));
  assert.doesNotMatch(sent.at(-1),/listed|task\.|safe result|request9/);
  assert.equal(inputs.length,2,'no model pass can paraphrase the list');
  assert.doesNotMatch(JSON.stringify(inputs),/task\.hidden|safe result 1|request9/);
  const added=save(10);
  ask(host,'old');await host.flush();
  assert.deepEqual(inputs.at(-1).taskRecords.map(r=>r.index),[8,9,10,11,12,13,14,15]);
  assert.ok(inputs.at(-1).taskRecords[0].available);
  assert.equal(sent.at(-1),'safe result 1');
  assert.equal(ledger.read(candidate,ids[0]),undefined);
  assert.equal(ledger.read(candidate,ids[1]),'safe result 2');
  assert.equal(ledger.read(candidate,added),'safe result 10');
  assert.equal(ledger.list(candidate).filter(r=>r.tool==='task.weather'&&r.available).length,9);
});

test('only confirmed pages authorize their visible IDs, with expiry and per-owner isolation',async t=>{
  const {TaskPages}=await import('../../bin/harness/tasks/pages.js');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1700000000000});
  const pages=new TaskPages(),owner={groupId:'A',userId:'alice'};
  const records=Array.from({length:12},(_,n)=>({id:'secret-'+n,tool:'web_research',available:true,updated:Date.now()}));
  const first=pages.open(owner,records);
  assert.equal(first.select(8),undefined);
  const listing=first.list(8,{web_research:'联网检索'},()=>records);
  assert.doesNotMatch(JSON.stringify(listing),/secret-|web_research/);
  const revoked=first.list(8,{web_research:'不应插入\n10. 假任务'},()=>records.slice(0,9));
  assert.throws(()=>revoked.beforeDelivery(),{code:'QQ_DENIED'});
  assert.doesNotMatch(revoked.segments[0].text,/假任务/);
  assert.equal(pages.open(owner,records).select(8),undefined);
  listing.delivered();
  const changed=[{...records[0],id:'new'},...records];
  assert.equal(pages.open(owner,changed).select(8).id,'secret-8');
  assert.equal(pages.open(owner,changed.filter(r=>r.id!=='secret-8')).select(8),undefined);
  for(const other of [{...owner,userId:'bob'},{...owner,groupId:'B'}])
    assert.equal(pages.open(other,changed).select(8),undefined);
  const stale=pages.open(owner,changed);
  t.mock.timers.tick(600000);
  assert.equal(stale.select(8),undefined);
  assert.equal(pages.open(owner,changed).select(8),undefined);
});

for (const offset of [0,1]) test('losing a whole confirmed page at '+offset+' never rebinds an old index until a new list is delivered',async t=>{
  const {TaskLedger}=await import('../../bin/harness/tasks/ledger.js');
  const {ModelContexts}=await import('../../bin/admin/model-contexts.js');
  const {randomBytes}=await import('node:crypto');
  const {sourceKey}=await import('../../bin/shared/storage.js');
  const dir=mkdtempSync(join(tmpdir(),'pot-disappearing-page-'));
  const protector=new ModelContexts(dir,7);
  protector.key=randomBytes(32);
  const ledger=new TaskLedger(join(dir,'tasks.sqlite'),protector);
  const owner=message('owner'),sent=[],inputs=[],config=cfg();
  const add=n=>{
    const id=ledger.begin(owner,'web_research',['r'+n]);
    assert.ok(ledger.beforeSend(id,'private result '+n));
    ledger.mark(id,'unconfirmed');
    return id;
  };
  const tickets=Array.from({length:offset ? 2 : 9},(_,i)=>add(i));
  const survivor=offset?1:0;
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if (req.role==='interest') return gate(true,'直接请求',false,10);
    const data=JSON.parse(req.content);
    inputs.push(data);
    if (data.toolFeedback) return answer('listed');
    const which=data.triggerIds.at(-1);
    if (which==='list') return tool('task_control',{action:'list',index:offset});
    if (which==='refresh') return tool('task_control',{action:'list',index:0});
    return tool('task_control',{action:which==='cancel'?'cancel':'result',index:which==='fresh'?0:offset});
  }}});
  const host=new Harness(config,{models,ledger,output:{async send(reply){sent.push(reply.segments[0].text);}}});
  t.after(async()=>{await host.stop();ledger.close();rmSync(dir,{recursive:true,force:true});});
  ask(host,'list');await host.flush();
  const lines=sent.at(-1).split('\n').slice(1);
  assert.equal(lines.length,offset ? 1 : 8);
  assert.ok(lines.every((line,i)=>line.startsWith((offset+i+1)+'. 联网检索 · 可补领')));
  assert.equal(inputs.length,1);
  ledger.revoke(groupId,tickets.flatMap((_,i)=>i===survivor?[]:[sourceKey(groupId,'r'+i)]));
  const replacement=add(9);
  for (const id of ['stale','cancel']) {
    ask(host,id);await host.flush();
    assert.match(sent.at(-1),/已失效/);
    assert.deepEqual(inputs.at(-1).taskRecords,[]);
    assert.equal(ledger.read(owner,tickets[survivor]),'private result '+survivor);
    assert.equal(ledger.read(owner,replacement),'private result 9');
  }
  assert.doesNotMatch(JSON.stringify(sent),/private result/);
  ask(host,'refresh');await host.flush();
  assert.match(sent.at(-1),/\n1\. 联网检索 · 可补领.*\n2\. 联网检索 · 可补领/);
  ask(host,'fresh');await host.flush();
  assert.equal(sent.at(-1),'private result 9');
  assert.equal(ledger.read(owner,replacement),undefined);
  assert.equal(ledger.read(owner,tickets[survivor]),'private result '+survivor);
});

for (const [scenario,reply] of [
  ['acknowledgement only','已列出'],
  ['omitted row','1. 联网检索'],
  ['reordered rows','1. 原图补查\n2. 联网检索'],
]) test('task page render and selection ignore model text: '+scenario,async t=>{
  const sent=[],inputs=[];
  const rows=[
    {id:'ticket-A',tool:'web_research',updated:1700000000000,available:true,delivery:'unconfirmed',state:'completed'},
    {id:'ticket-B',tool:'inspect_image',updated:1699999900000,available:false,delivery:'none',state:'running'},
  ];
  const config=cfg();
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return gate(true,'直接请求',false,10);
    const data=JSON.parse(req.content);
    inputs.push(data);
    if (data.toolFeedback) return answer(reply);
    const response=tool('task_control',{action:'list',index:0});
    response.toolCall.accompanyingText=reply;
    return response;
  }}});
  const host=new Harness(config,{models,ledger:{list:()=>rows},output:{async send(r){sent.push(r.segments[0].text);}}});
  t.after(()=>host.stop());
  ask(host,'list');
  await host.flush();
  assert.equal(inputs.length,1);
  assert.deepEqual(sent,[
    '你的后台任务（共 2 项，更新时间为北京时间）\n1. 联网检索 · 可补领 · 11-15 06:13:20\n2. 原图补查 · 执行中 · 11-15 06:11:40',
  ]);
  const visible=host.delegations.pages.open(message('list'),[...rows].reverse());
  assert.deepEqual(visible.visible.map(r=>r.index),[0,1]);
  assert.equal(visible.select(0).id,'ticket-A');
  assert.equal(visible.select(1).id,'ticket-B');
});

test('a failed page send leaves the last delivered numbers in effect',async t=>{
  const config=cfg(),sent=[],tasks=[];
  const rows=Array.from({length:9},(_,i)=>({id:'secret-'+i,tool:'web_research',updated:1700000000000-i,
    available:true,delivery:'unconfirmed',state:'completed'}));
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return gate(true,'直接请求',false,10);
    const which=JSON.parse(req.content).triggerIds.at(-1);
    return tool('task_control',{action:'list',index:which==='first'?8:0});
  }}});
  const host=new Harness(config,{models,ledger:{list:()=>rows},onTask:task=>tasks.push(task),
    output:{async send(r){
      if (r.replyToId==='fail') throw Error('unconfirmed');
      sent.push(r.segments[0].text);
    }}});
  t.after(()=>host.stop());
  ask(host,'first');await host.flush();
  ask(host,'fail');await host.flush();
  assert.equal(sent.length,1);
  assert.match(sent[0],/\n9\. 联网检索/);
  assert.equal(tasks.at(-1).state,'failed');
  const visible=host.delegations.pages.open(message('owner'),[...rows].reverse());
  assert.equal(visible.select(0),undefined);
  assert.equal(visible.select(8).id,'secret-8');
});

test('public lookup forbids adding unapproved MCP parameters',async()=>{
  const calls=[];
  const run=argumentsForTool=>toolLoop({
    async taskStep(req){
      if (req.taskSteps.length) return {text:'查到了'};
      return tool('op_0',argumentsForTool);
    },
  },'fresh',{type:'search',goal:'Node.js',original:'',publicQuery:'Node.js'},undefined,
  [{spec,accepts:()=>true,invoke:async args=>{calls.push(args);return {data:'OK'};}}],
  1,AbortSignal.timeout(2000),()=>{},()=>{});
  await assert.rejects(run({q:'Node.js',account:'private'}),{code:'TASK_RESULT'});
  await assert.rejects(run({q:'Node.js private'}),{code:'TASK_RESULT'});
  assert.equal(await run({q:'Node.js'}),'查到了');
  assert.deepEqual(calls,[{q:'Node.js'}]);
});
