import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,copyFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {MentionAgent} from '../../bin/harness/mention.js';
import {loadConfig} from '../../bin/harness/config.js';
import {recognitionScope} from '../../bin/harness/recognition.js';
import {InterestSettings} from '../../bin/admin/interest-settings.js';
import {modelReply,tool} from './tool-fixtures.mjs';

const room='qq:123:group:one',other='qq:123:group:two',dm='qq:123:friend:alice';
const message=(id,text,extra={})=>({id,text,groupId:room,userId:'alice',...extra});
const high={reply:true,reason:'感兴趣',interestScore:10};
function setup(t,respond,ports={},options={}) {
  const dir=mkdtempSync(join(tmpdir(),'pot-plan-'));
  copyFileSync(new URL('../../config/harness.defaults.json',import.meta.url),join(dir,'harness.defaults.json'));
  const file=join(dir,'harness.json');
  const config={...loadConfig(file),directWindowMs:0,...options};
  const requests=[],sent=[],tasks=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    const data=JSON.parse(req.content);
    const call={role:req.role,system:req.system,tools:req.tools,data,id:data.triggerIds?.at(-1)};
    requests.push(call);
    const result=await respond(call);
    return result?.toolCall ? result : modelReply(result??(req.role==='interest' ? high : {text:'回复'}));
  }}});
  const host=new Harness(config,{models,mentions:new MentionAgent(models,config),onTask:j=>tasks.push(j),
    output:{async send(r){sent.push(r);return {id:'reply'+sent.length};}},...ports});
  t.after(async()=>{await host.stop();rmSync(dir,{recursive:true,force:true});});
  const turn=async(...messages)=>{for(const m of messages)host.receive(m);await host.flush();};
  return {dir,file,config,host,turn,requests,sent,tasks};
}

test('ambient is bounded read-only turn data after focus, never a persistent or future trigger',async t=>{
  const {host,turn,requests}=setup(t,({role,id})=>{
    if (role==='interest') return id==='after' ? {...high,focus:[1],context:{ambient:'extended'}} :
      id==='none' ? {...high,context:{ambient:'none'}} : {reply:false};
  });
  await turn(message('foreign','别的群',{groupId:other}));
  await turn(message('old','过期背景',{timestamp:Date.now()-130000}));
  await turn(message('gone','撤回前'));
  host.withdraw(room,'gone');
  await turn(message('src','上一句',{attachments:[{id:'x',kind:'image',description:'蓝色的猫'}]}));
  await turn(message('other','无关前文'),message('chosen','这只呢'),message('after','未来消息'));
  const call=requests.find(c=>c.role==='main');
  assert.deepEqual(call.data.triggerIds,['chosen']);
  assert.deepEqual(call.data.messages.map(m=>m.id),['chosen']);
  assert.deepEqual(call.data.recentAmbient.map(m=>m.id),['src','other']);
  assert.equal(call.data.recentAmbient[0].image,'蓝色的猫');
  assert.doesNotMatch(JSON.stringify(call.data),/过期背景|撤回前|未来消息|别的群/);
  assert.doesNotMatch(JSON.stringify(host.mainHistories.get(room).snapshot()),/上一句|无关前文/);
  await turn(message('noise','这次也不带上'));
  await turn(message('none','新话题'));
  assert.equal(requests.at(-1).data.recentAmbient,undefined);
  assert.equal(requests.at(-1).system,call.system);
});

test('short context uses a UTF-8 budget and excludes secrets, prior admissions and self replies',async t=>{
  const {turn,requests}=setup(t,({role,id})=>{
    if (role==='interest') return id==='go'||id==='first'?high:{reply:false};
  });
  await turn(message('first','前一个话题'));
  await turn(...Array.from({length:8},(_,i)=>message('row'+i,'😀'.repeat(250)+i)));
  await turn(message('token','https://example.org/?rkey=secret'));
  await turn(message('go','接话'));
  const tail=requests.at(-1).data.recentAmbient;
  assert.ok(tail.length>0 && tail.length<=6 && Buffer.byteLength(JSON.stringify(tail))<=2048);
  assert.ok(tail.every(m=>m.id.startsWith('row') && !m.text.includes('�')));
});

test('ordinary mentions wait for the gate; a non-mention may request the separate analyst',async t=>{
  const {turn,requests}=setup(t,({role,id,data})=>{
    if(role==='interest') return id==='no'?{reply:false}:id==='deep'?{...high,context:{mention:true}}:high;
    if(role==='mention')return {summary:'关联信息',sourceIds:data.recentIds.slice(-1)};
  });
  await turn(message('no','不接话',{mentionedBot:true}));
  await turn(message('short','你好',{mentionedBot:true}));
  await turn(message('deep','前面两人的说法有何区别'));
  assert.deepEqual(requests.map(r=>r.role),['interest','interest','main','interest','mention','main']);
  assert.equal(requests.at(-1).data.mention.summary,'关联信息');
  assert.equal(requests.at(-1).data.recentAmbient,undefined);
});

test('a distant quoted @ can start analysis before the gate completes, without later messages', {timeout:3000},async t=>{
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  const {host,turn,requests,sent}=setup(t,({role,id,data})=>{
    if(role==='interest') return id==='ask'?hold.promise:{reply:false};
    if(role==='mention'){
      started.resolve(data.recentIds);
      return {summary:'引用老消息',sourceIds:['old']};
    }
  });
  await turn(message('old','被引用的旧话题'),...Array.from({length:12},(_,i)=>message('n'+i,'其他话题'+i)));
  host.receive(message('ask','这个怎么看',{mentionedBot:true,replyToId:'old'}));
  const ids=await started.promise;
  assert.ok(ids.includes('old'));
  assert.equal(sent.length,0);
  hold.resolve(high);
  await host.flush();
  assert.equal(requests.filter(r=>r.role==='mention').length,1);
  assert.equal(requests.at(-1).data.mention.summary,'引用老消息');
});

test('group settings persist independently, take effect live and never leak into Main or another room',async t=>{
  const {config,turn,file,dir,requests,sent}=setup(t,({role})=>role==='interest'?{...high,interestScore:5}:undefined);
  const scope=recognitionScope(room);
  const settings=new InterestSettings(config,file,()=>[scope]);
  const next={proactiveInterestThreshold:4,attentionNote:'本群专属暗号'};
  const original=readFileSync(file,'utf8');
  for (const bad of [{attentionNote:'字'.repeat(201)},{attentionNote:'x\u202e'},{persona:'坏'},{directInterestThreshold:11}])
    assert.throws(()=>settings.save({scope,previous:{},next:bad}));
  assert.throws(()=>settings.save({scope:recognitionScope(other),previous:{},next}));
  settings.save({scope,previous:{},next});
  assert.throws(()=>settings.save({scope,previous:{},next}));
  assert.equal(readFileSync(file,'utf8'),original);
  assert.deepEqual(loadConfig(file).interestGroups[scope],next);
  await turn(message('one','同样的提问'));
  await turn(message('two','同样的提问',{groupId:other}));
  assert.deepEqual(sent.map(r=>r.replyToId),['one']);
  assert.deepEqual(requests.filter(r=>r.system.includes('本群专属暗号')).map(r=>[r.role,r.id]),[['interest','one']]);
  settings.save({scope,previous:next,next:{}});
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'interest.local.json'),'utf8')),{byGroup:{}});
  await turn(message('three','同样的提问'));
  assert.equal(sent.length,1);
});

test('plain private turns skip Interest, retain quiet and defer semantics, and never duplicate the first half',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {host,requests,sent,turn}=setup(t,({role,id})=>{
    if (role==='main' && id==='quiet') return {quiet:true};
    if (role==='main' && id==='half') return {defer:true};
  },{},{directWindowMs:3000});
  const pm=(id,text,extra)=>message(id,text,{groupId:dm,explicit:true,...extra});
  await turn(pm('quiet','不用回复'));
  assert.equal(sent.length,0);
  host.receive(pm('half','等下，还有'));
  t.mock.timers.tick(3000);
  await host.scheduler.idle();
  host.receive(pm('rest','这个问题'));
  t.mock.timers.tick(3000);
  await host.scheduler.idle();
  assert.deepEqual(requests.map(c=>c.role),['main','main','main']);
  assert.deepEqual(sent.map(r=>r.sourceIds),[['half','rest']]);
  assert.equal(requests.at(-1).data.messages.filter(m=>m.id==='half').length,1);
  await turn(pm('quoted','看看上面',{unresolvedQuote:true}));
  assert.equal(requests.at(-2).role,'interest');
});

function lookup(t) {
  const started=Promise.withResolvers(),release=Promise.withResolvers(),queries=[];
  const state=setup(t,({role,id,data})=>{
    if (role==='main' && data.goal) return {query:'显卡价格 2026'};
    if (role==='main' && id==='ask' && !data.web) return {text:'查一下',webFetch:{prompt:'显卡价格'}};
  },{research:async (group,task,signal)=>{
    queries.push({group,task,signal});
    if (queries.length===1) {
      started.resolve();
      return release.promise;
    }
    return {status:'found',sources:[],summary:'新资料'};
  }});
  state.host.receive(message('ask','查一下显卡价格',{mentionedBot:true}));
  return {...state,started:started.promise,release,queries};
}

test('a scoped web amendment replaces stale research once and binds the final delivery to both sources',
  {timeout:3000},async t=>{
  const {host,started,requests,queries,sent,release}=lookup(t);
  await started;
  assert.equal(host.receive(message('note','补一句要 2026 版')).status,'observed');
  await host.flush();
  release.resolve({status:'found',sources:[],summary:'过期资料'});
  assert.equal(queries[0].signal.aborted,true);
  assert.deepEqual(queries.map(q=>q.task.prompt),['显卡价格','显卡价格 2026']);
  assert.deepEqual(requests.map(r=>r.role),['interest','main','main','main']);
  assert.deepEqual(requests[2].data,{goal:'显卡价格',notes:['补一句要 2026 版']});
  assert.equal(requests[2].tools,undefined);
  assert.deepEqual(sent.map(r=>[r.replyToId,r.sequence,r.sourceIds]),[['ask',1,['ask']],['ask',2,['ask','note']]]);
  assert.equal(requests.at(-1).data.web.summary,'新资料');
  assert.deepEqual(requests.at(-1).data.lookupSupplements,['补一句要 2026 版']);
  assert.equal(requests.at(-1).tools,undefined);
  assert.doesNotMatch(JSON.stringify(host.mainHistories.get(room).snapshot()),/2026|新资料/);
});

test('explicit cancellation interrupts only the adjacent lookup without delivering another message',
  {timeout:3000},async t=>{
  const {host,started,queries,sent}=lookup(t);
  await started;
  assert.equal(host.receive(message('stop','算了不用查了')).status,'observed');
  await host.flush();
  assert.equal(queries[0].signal.aborted,true);
  assert.deepEqual(sent.map(r=>r.sequence),[1]);
  assert.equal(host.delegations.snapshot(String).length,0);
});

test('a message by a different member breaks adjacency and never enters the frozen result',
  {timeout:3000},async t=>{
  const {host,started,queries,release,requests,sent}=lookup(t);
  await started;
  assert.notEqual(host.receive(message('other','不用查了',{userId:'bob'})).status,'observed');
  assert.notEqual(host.receive(message('late','补一句只看去年')).status,'observed');
  release.resolve({status:'empty',sources:[]});
  await host.flush();
  assert.equal(queries.length,1);
  const final=requests.find(r=>r.data.web);
  assert.doesNotMatch(JSON.stringify(final.data),/不用查了|去年/);
  assert.deepEqual(sent.filter(r=>r.replyToId==='ask').map(r=>r.sequence),[1,2]);
});

test('an accepted memory lookup can take a supplement, and recalling it cancels the result',
  {timeout:3000},async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const {host,sent,requests}=setup(t,({role})=>role==='interest'?{...high,needRag:true}:undefined,
    {profiles:{async get(){started.resolve();return release.promise;}}});
  host.receive(message('a','记得吗',{mentionedBot:true}));
  await started.promise;
  assert.equal(host.receive(message('extra','补充一下，看上周的')).status,'observed');
  host.withdraw(room,'extra');
  release.resolve('提取结果');
  await host.flush();
  assert.deepEqual(sent.map(r=>r.sequence),[1]);
  assert.deepEqual(requests.map(c=>c.role),['interest']);
});

test('a history amendment stays in the final answer and does not change the database query or permissions',
  {timeout:3000},async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const queries=[];
  const {host,requests,sent}=setup(t,({role,data})=>{
    if (role==='main' && !data.toolFeedback) return tool('history_exact',{from:'07:00',to:'08:00'});
  },{archive:{
    groupProfile(){},prepareGroup(){},
    async withHistory(last,first,request,signal,answer){
      queries.push(request);
      started.resolve();
      await release.promise;
      return answer({status:'complete',items:[]},signal);
    },
  }});
  host.receive(message('history','帮我查一下七点的群记录',{mentionedBot:true}));
  await started.promise;
  assert.equal(host.receive(message('format','补充一下，用一句话概括')).status,'observed');
  release.resolve();
  await host.flush();
  assert.equal(queries.length,1);
  assert.equal(queries[0].args.from,'07:00');
  assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  assert.deepEqual(requests.at(-1).data.lookupSupplements,['补充一下，用一句话概括']);
  assert.equal(requests.at(-1).tools,undefined);
});

test('pending receipts take cancellations and amendments before admitting any work',{timeout:4000},async t=>{
  for (const mode of ['cancel','withdraw','amend','failed']) {
    const ack=Promise.withResolvers(),release=Promise.withResolvers();
    const sends=[],queries=[];
    const {host,requests}=setup(t,({role,data})=>{
      if (data.goal) return '```json\n{"query":"2026年5月 显卡"}\n```';
      if (role==='main' && !data.web) return {text:'查一下',webFetch:{prompt:'显卡价格'}};
    },{output:{async send(reply){
      sends.push(reply);
      if(reply.sequence===1) {
        ack.resolve();await release.promise;
        if(mode==='failed')throw Error('receipt uncertain');
      }
    }},research:async (_,task)=>{queries.push(task.prompt);return {status:'found',sources:[]};}});
    host.receive(message('ask','帮我查一下',{mentionedBot:true}));
    await ack.promise;
    assert.equal(host.receive(message('change',mode==='cancel'?'算了不用查了':'补一句只看 2026/05 以后')).status,'observed');
    if(mode==='withdraw')host.withdraw(room,'change');
    assert.deepEqual(queries,[]);
    release.resolve();
    await host.flush();
    assert.deepEqual(queries,mode==='amend'?['2026年5月 显卡']:[]);
    assert.deepEqual(sends.map(r=>r.sequence),mode==='amend'?[1,2]:[1]);
    assert.equal(requests.filter(r=>r.role==='interest').length,1);
  }
});

test('invalid query rewrites retry and only format errors can reuse the public goal',{timeout:4000},async t=>{
  for(const mode of ['malformed','recover','refuse','unsafe','url']){
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    const queries=[];
    const url=mode==='url'?'https://example.org/guide':undefined;
    let rewrites=0;
    const {host,requests}=setup(t,({role,data})=>{
      if (data.goal) {
        rewrites++;
        if(mode==='refuse')return {query:null};
        if(mode==='unsafe')return {query:'https://example.org/private'};
        if(mode==='recover'&&rewrites===2)return {query:'公开价格 中英文'};
        return '{broken';
      }
      if(role==='main'&&!data.web)return {text:'查一下',webFetch:{prompt:'公开价格',url}};
    },{research:async (_,task)=>{
      queries.push(task.prompt);
      if(queries.length===1){started.resolve();return release.promise;}
      return {status:'empty',sources:[]};
    }},{outputRetries:1});
    host.receive(message('ask','查一下 '+(url??'价格'),{mentionedBot:true}));
    await started.promise;
    assert.equal(host.receive(message('note','只要中/英文')).status,'observed');
    release.resolve({status:'found',sources:[]});
    await host.flush();
    const expected={malformed:['公开价格','公开价格'],recover:['公开价格','公开价格 中英文']};
    assert.deepEqual(queries,expected[mode]??['公开价格']);
    assert.equal(rewrites,mode==='url'?0:expected[mode]?2:1);
    assert.equal(requests.at(-1).data.web.status,mode==='url'?'found':expected[mode]?'empty':'blocked');
    assert.deepEqual(requests.at(-1).data.lookupSupplements,['只要中/英文']);
  }
});
