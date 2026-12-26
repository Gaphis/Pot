import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileDir } from './profile-fixtures.mjs';
import { join } from 'node:path';
import { MemberDirectory, memberKey, idFor } from '../../bin/admin/members.js';
import { ProfileManager, isProfileCommand } from '../../bin/admin/profiles.js';
import { ProfileTargets } from '../../bin/admin/profile-targets.js';
import { communicationGuide, protectProfileReply } from '../../bin/harness/profile-read.js';
import { mainTools } from '../../bin/harness/main-tools.js';
import { toolPolicy } from '../../bin/harness/tool-policy.js';
import { Scheduler } from '../../bin/harness/scheduler.js';

const group='qq:123:group:G', other='qq:123:group:H';
const user='synthetic-speaker', peer='synthetic-target';
const message=(id,text,userId=user,groupId=group)=>({id,text,userId,groupId,timestamp:Date.now(),attachments:[]});
const run=read=>read(new AbortController().signal,()=>true);

test('member lookup binds a unique in-room card/username or explicit short ID and only trusts outer mentions',async t=>{
  const dir=new MemberDirectory(join(profileDir(),'members.json'));
  const now=Date.now(), key=memberKey(group,peer), id=idFor(key);
  dir.observe(group,peer,now,{card:'小林',username:'林子'});
  dir.observe(other,user,now,{card:'小林',username:'隔壁'});
  const resolve=(room,name)=>dir.resolveProfile(room,name);
  const targets=new ProfileTargets();
  const ask=message('q','查看 @小林、林子、隔壁和 '+id+' 的画像');
  const pick=(name,m=ask)=>targets.select([m],name,resolve);
  for(const name of ['小林','@林子',id]) assert.deepEqual(pick(name),{key,mentioned:false});
  assert.deepEqual(pick('me'),{key:memberKey(group,user),mentioned:false});
  for(const name of ['隔壁',peer,'mentioned']) assert.equal(pick(name).status,'unknown');
  assert.equal(pick('小林',message('2','帮我看一下画像')).status,'unknown');
  assert.equal(pick('me',{...ask,groupId:'qq:123:friend:G'}).status,'unknown');
  assert.equal(pick('me',{...ask,clipped:true}).status,'unknown');
  dir.observe(group,'third',now,{username:'小林'});
  assert.equal(pick('小林').status,'ambiguous');
  targets.observe(ask,{targets:[peer]});
  assert.deepEqual(pick('mentioned'),{key,mentioned:true});
  assert.equal(pick('mentioned',{...ask,groupId:other}).status,'unknown');
  const extra=message('second','还有这位');
  targets.observe(extra,{targets:['third']});
  assert.equal(targets.select([ask,extra],'mentioned',resolve).status,'ambiguous');
  assert.equal(targets.select([ask,{...extra,userId:'someone-else'}],'mentioned',resolve).key,memberKey(group,'third'));
  targets.observe(ask,{targets:[peer],ambiguousTarget:true});
  assert.equal(pick('mentioned').status,'ambiguous');
  targets.withdraw(group,ask.id);
  assert.equal(pick('mentioned').status,'unknown');
  assert.equal(pick('mentioned',extra).key,memberKey(group,'third'));
  targets.clear();
  assert.equal(pick('mentioned').status,'unknown');
  await dir.flush();
});

function instance(t) {
  const calls=[],host={background:new Scheduler()};
  const models={
    ready:true,roleReady:()=>true,
    async refreshProfile(input,signal,scope,opt){
      opt.beforeAttempt();
      const parsed=JSON.parse(input);
      calls.push(parsed.utterances);
      const facts=parsed.previous.facts.length ? parsed.previous.facts.map(f=>({keep:f.ref})) :
        [{kind:'interest',topic:'咖啡',text:'喜欢手冲',evidence:[{source:'s1',excerpt:'咖啡'}]}];
      const raw=JSON.stringify({schemaVersion:1,facts,summary:[0],retired:[]});
      opt.validate(raw);
      return raw;
    },
  };
  const manager=new ProfileManager(profileDir(),{hours:6,recentDays:5,retentionDays:7,mentionDailyRequests:1},models,{
    host:()=>host,groups:()=>[group],changed:()=>{},report:()=>{},
    resolveMember:(room,name)=>room===group && name==='小林' ? memberKey(group,peer) : undefined,
  });
  t.after(()=>manager.stop());
  const ask=(id,at=true)=>{
    const m={...message(id,'请重新读取小林的画像'),mentionedBot:at};
    assert.equal(manager.accept(m,{role:'member'}),false);
    return manager.prepareRead([m],'小林');
  };
  return {manager,models,calls,ask,host};
}

test('one group mention refreshes all pending slices before reading, with a frozen cutoff and shared quota',async t=>{
  const {manager,ask,calls,models}=instance(t);
  assert.equal((await run(ask('before'))).status,'empty');
  for(let i=0;i<26;i++) manager.accept(message('post'+i,'今天手冲咖啡第'+i+'杯',peer));
  const read=ask('first');
  manager.accept(message('late','之后才提的咖啡',peer));
  const {isCurrent,...result}=await run(read);
  assert.deepEqual(result,{status:'updated',subject:'member',guidance:{traits:['喜欢手冲']}});
  assert.ok(isCurrent());
  assert.ok(calls.length>=2);
  assert.equal(calls.flat().length,26);
  assert.equal(manager.detail(group,memberKey(group,peer)).pending,1);
  assert.deepEqual(await run(ask('second')),{status:'limited'});
  assert.equal((await run(ask('plain',false))).status,'updated');
  assert.equal(calls.at(-1)[0].text,'之后才提的咖啡');
  assert.equal(isCurrent(),false);
  const count=calls.length;
  models.ready=false;
  assert.equal((await run(ask('cached'))).status,'current');
  assert.equal(calls.length,count);
  manager.accept(message('delta','我对咖啡的看法有变化',peer));
  assert.deepEqual(await run(ask('fail',false)),{status:'unavailable'});
  assert.equal(manager.detail(group,memberKey(group,peer)).pending,1);
  assert.equal(manager.detail(group,memberKey(group,user)),undefined);
});

test('a direct read finishes the newer background draft between slices without absorbing later messages',
  {timeout:3000},async t=>{
  const {manager,models,host,calls,ask}=instance(t);
  const key=memberKey(group,peer);
  for (let i=1;i<=25;i++) manager.accept(message('m'+i,'咖啡'+i,peer));
  const read=ask('queued');
  for (let i=26;i<=28;i++) manager.accept(message('m'+i,'咖啡'+i,peer));
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const refresh=models.refreshProfile;
  models.refreshProfile=async(...args)=>{
    const result=await refresh(...args);
    if (calls.length===1) {started.resolve();await release.promise;}
    return result;
  };
  assert.equal(manager.manual(group,key),true);
  manager.tick();
  await started.promise;
  manager.accept(message('late','咖啡29',peer));
  let result,draft;
  const direct=host.background.schedule('direct',group,['queued'],async signal=>{
    draft=manager.detail(group,key).draft;
    result=await read(signal,()=>true);
    return 'observed';
  });
  release.resolve();
  assert.equal((await direct.done).state,'completed');
  assert.ok(draft);
  assert.equal(result.status,'updated');
  assert.deepEqual(result.guidance,{traits:['喜欢手冲']});
  assert.equal(result.isCurrent(),true);
  assert.deepEqual(calls.flat().map(m=>m.text),Array.from({length:28},(_,i)=>'咖啡'+(i+1)));
  const detail=manager.detail(group,key);
  assert.equal(detail.cursor,28);
  assert.equal(detail.pending,1);
  assert.equal(detail.draft,undefined);
  assert.deepEqual(await run(ask('another')),{status:'limited'});
});

test('a newer published profile satisfies an older queued read without charging another mention',async t=>{
  const {manager,ask,calls}=instance(t);
  manager.accept(message('one','喜欢咖啡',peer));
  const queued=ask('queued');
  manager.accept(message('two','今天喝了咖啡',peer));
  assert.equal((await run(ask('first-to-run',false))).status,'updated');
  const latest=await run(queued);
  assert.equal(latest.status,'updated');
  assert.deepEqual(latest.guidance,{traits:['喜欢手冲']});
  assert.ok(latest.isCurrent());
  assert.equal(calls.length,1);
  manager.accept(message('three','今天也喝咖啡',peer));
  assert.equal((await run(ask('next'))).status,'updated');
  assert.equal(latest.isCurrent(),false);
});

test('revoke, cancel and withdrawn source invalidate in-flight profile reads before publication',async t=>{
  const {manager,models,ask}=instance(t);
  manager.accept(message('p','我喜欢咖啡',peer));
  let allowed=true;
  const refresh=models.refreshProfile;
  models.refreshProfile=async(...args)=>{
    const raw=await refresh(...args);
    allowed=false;
    return raw;
  };
  const signal=new AbortController();
  assert.deepEqual(await ask('revoke',false)(signal.signal,()=>allowed),{status:'unavailable'});
  assert.equal(manager.detail(group,memberKey(group,peer)).pending,1);
  models.refreshProfile=async(...args)=>{
    const raw=await refresh(...args);
    signal.abort();
    return raw;
  };
  await assert.rejects(ask('cancel',false)(signal.signal,()=>true),{name:'AbortError'});
  assert.equal(manager.detail(group,memberKey(group,peer)).pending,1);
  models.refreshProfile=async(...args)=>{
    const raw=await refresh(...args);
    manager.withdraw(group,'p');
    return raw;
  };
  assert.deepEqual(await run(ask('withdraw',false)),{status:'unavailable'});
  assert.equal(manager.available(group,peer),false);
});

test('profile tools preserve compound emoji in member names and search terms without accepting controls',async()=>{
  const policy=toolPolicy.parse({});
  const triggers=[message('emoji','查看小林🐈‍⬛的画像')];
  const tools=mainTools.resolve({kind:'direct',triggers,profileEnabled:true,profileRead:true,
    followUp:true,profileLookup:true},policy,'model');
  const seen=[];
  for(const [name,key,value] of [['profile_read','target','小林🐈‍⬛'],['profile_lookup','topic','捂脸🤦‍♂️']]) {
    const bind=text=>tools.bind({name,arguments:{[key]:text}});
    for(const bad of ['\u200d','\u202e','\u200b','\u2066','\u0000','\n','\u2028'])
      assert.throws(()=>bind(bad==='\u200d'?bad:value+bad),{code:'INVALID_MAIN_SCHEMA'});
    await bind(value).invoke({groupId:group,triggers,signal:AbortSignal.timeout(1000),allowed:()=>true,host:{
      phase:'followUp',turn:{last:triggers[0]},check(){},view(){},
      ports:{prepareProfileRead:s=>seen.push(s),lookupProfile:s=>seen.push(s)},
    }});
  }
  assert.deepEqual(seen,['小林🐈‍⬛','捂脸🤦‍♂️']);
});

test('profile_read is a single, policy-gated tool and cannot supply SQL or a foreign identity',async()=>{
  const policy=toolPolicy.parse({});
  const triggers=[message('a','重新读一下我的画像')];
  const turn={kind:'direct',triggers,profileEnabled:true,profileRead:true};
  const resolve=extra=>mainTools.resolve({...turn,...extra},policy,'model');
  assert.ok(resolve().has('profile_read') && resolve({followUp:true}).has('profile_read'));
  assert.ok(!resolve({triggers:[{...triggers[0],groupId:'qq:123:friend:G'}]}).has('profile_read'));
  for (const extra of [{profileRead:false},{profileEnabled:false},{scheduled:true},{toolFeedback:{name:'x',data:[]}}])
    assert.ok(!resolve(extra).has('profile_read'));
  const bind=args=>resolve().bind({name:'profile_read',arguments:args});
  for (const args of [{target:'me',sql:'SELECT 1'},{target:'me',groupId:other},{target:'me',userId:peer},{target:' '}])
    assert.throws(()=>bind(args),{code:'INVALID_MAIN_SCHEMA'});
  const call=bind({target:'me'});
  policy.byGroup[group]={deny:['recall_memory']};
  assert.ok(!resolve().has('profile_read'));
  await assert.rejects(call.invoke({triggers,groupId:group,allowed:()=>true,signal:AbortSignal.timeout(1000)}),
    {code:'INVALID_MAIN_SCHEMA'});
  delete policy.byGroup[group];
  policy.byModel.model={deny:['profile_read']};
  assert.ok(!resolve().has('profile_read'));
  for(const text of ['重新读取小林的画像','帮我看一下自己的画像','查看成员画像']) assert.equal(isProfileCommand(text),false);
  for(const text of ['更新我的画像','/profile','删除我的画像']) assert.equal(isProfileCommand(text),true);
});

test('only published communication hints reach Main and a copied guide never becomes the public answer',()=>{
  const fact=(kind,text,source='private-source')=>({
    kind,topic:'语气',text,ref:kind,
    evidence:(kind==='replyInferred' ? [source,'another-source'] : [source]).map(source=>({source,at:Date.now()})),
  });
  const guidance=communicationGuide({summary:[],serial:1,facts:[
    fact('interest','爱咖啡'),fact('communication','后台备注','manual-123'),fact('activity','刚去了哪里'),
    fact('address','真名'),fact('preference','手机12345678901'),fact('replyExplicit','温和点'),
    fact('replyInferred','多鼓励'),fact('replyManual','私下改动'),fact('replyPending','待确认'),
  ]});
  assert.deepEqual(guidance,{traits:['爱咖啡'],explicit:['语气 · 温和点'],inferred:['语气 · 多鼓励']});
  const result={status:'current',subject:'member',guidance};
  for(const text of ['爱 咖啡！','温和点','我猜是多鼓励',JSON.stringify(guidance)])
    assert.doesNotMatch(protectProfileReply(text,result),/咖啡|温和|鼓励|guidance/);
  assert.equal(protectProfileReply('看过啦',result),'看过啦');
});

test('portrait drawings and game updates pass through to chat while explicit profile requests remain reserved',()=>{
  for(const text of ['帮我生成一张李白的画像','游戏更新了角色画像','那个画像明天才更新','profile 这个词怎么翻译'])
    assert.equal(isProfileCommand(text),false,text);
  for(const text of ['<@900> 请帮我刷新一下我的画像！','/profile refresh','删除我的画像','忘记我。'])
    assert.equal(isProfileCommand(text),true,text);
});
