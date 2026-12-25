import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileConfig, profileDir } from './profile-fixtures.mjs';
import { GroupProfiles } from '../../bin/admin/profile-store.js';
import { ProfileManager } from '../../bin/admin/profiles.js';
import { memberKey } from '../../bin/harness/member-id.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { mainTools } from '../../bin/harness/main-tools.js';
import { toolPolicy } from '../../bin/harness/tool-policy.js';
import { tool } from './tool-fixtures.mjs';

const group='qq:11:group:example', user='synthetic-member-a';
const other='qq:11:group:other';
const message=(id,text)=>({id,text,groupId:group,userId:user,timestamp:Date.now(),attachments:[]});

function seed(root,groupId,userId,value) {
  const store=new GroupProfiles(root,groupId,6,7);
  const now=Date.now();
  try {
    store.append({...message('event-'+userId,'只用于验证的原话，喝咖啡喜欢'+value),groupId,userId},undefined,now);
    const evidence=[{source:'s1',excerpt:'咖啡'}];
    store.commit(store.prepare(memberKey(groupId,userId),now),JSON.stringify({
      schemaVersion:1,summary:[0],retired:[],facts:[
        {kind:'interest',topic:'饮品',text:'喜欢研究饮品',evidence},
        {kind:'preference',topic:'咖啡',text:value,evidence},
      ],
    }),now);
  } finally {store.close();}
}

test('a scoped profile tool reads SQLite only on demand and returns just the focused member’s matching facts',async t=>{
  const root=profileDir();
  seed(root,group,user,'喜欢浅烘');
  seed(root,group,'synthetic-member-b','其他成员');
  seed(root,other,user,'另一个群');
  const config=profileConfig();
  const calls=[],sent=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(request){
    const data=JSON.parse(request.content);
    calls.push({...request,data});
    if(request.role==='interest')return {text:JSON.stringify({
      reply:true,reason:'直接请求',needRag:data.triggerIds.at(-1)==='asked',
    })};
    if(request.tools?.some(t=>t.name==='profile_lookup'))return tool('profile_lookup',{topic:'咖啡'});
    return {text:'{"text":"ok"}'};
  }}});
  const profiles=new ProfileManager(root,config.profileRefresh,models,{
    host:()=>bot,groups:()=>[group],changed:()=>{},report:()=>{},
  });
  const bot=new Harness(config,{models,profiles,profileEnabled:()=>true,
    output:{async send(reply){sent.push(reply);}}});
  t.after(async()=>{await bot.stop();profiles.stop();});
  for(const id of ['hello','asked']){
    bot.receive({...message(id,id==='asked'?'我之前偏好哪种豆子？':'你好'),mentionedBot:true});
    await bot.flush();
  }
  const mains=calls.filter(c=>c.role==='main');
  assert.equal(mains.length,3);
  assert.deepEqual(mains[0].tools.map(t=>t.name),['profile_read']);
  assert.deepEqual(JSON.parse(mains[0].data.profile),{summary:'喜欢研究饮品'});
  assert.deepEqual(mains[1].tools.map(t=>t.name),['profile_read','profile_lookup']);
  assert.deepEqual(mains[2].data.toolFeedback,{name:'profile_lookup',data:['喜欢浅烘']});
  assert.equal(mains[2].tools,undefined);
  assert.deepEqual(sent.map(s=>s.sequence),[undefined,1,2]);
  assert.doesNotMatch(JSON.stringify(mains),/另一个群|其他成员|只用于验证的原话|synthetic-member-|[a-f0-9]{64}|state\.sqlite/);
  assert.equal(profiles.lookup(other,user,'咖啡'),undefined);
  profiles.withdraw(group,'event-'+user);
  assert.deepEqual(profiles.lookup(group,user,'咖啡'),[]);
});

test('profile tools reject foreign identity, SQL, invalid phases and policy changes after binding',async()=>{
  const policy=toolPolicy.parse({});
  const triggers=[message('hello','你好')];
  const turn={kind:'direct',triggers,followUp:true,profileEnabled:true,profileLookup:true};
  const resolve=extra=>mainTools.resolve({...turn,...extra},policy,'model');
  for (const extra of [{followUp:false},{profileEnabled:false},{scheduled:true},{toolFeedback:{name:'other',data:[]}}])
    assert.ok(!resolve(extra).has('profile_lookup'));
  const bind=args=>resolve().bind({name:'profile_lookup',arguments:args});
  for (const args of [{topic:'咖啡',sql:'select 1'},{topic:'咖啡',userId:'other'},
      {topic:'咖啡',groupId:other},{topic:' '},{topic:'a'.repeat(25)}])
    assert.throws(()=>bind(args),{code:'INVALID_MAIN_SCHEMA'});
  const invocation=bind({topic:'咖啡'});
  policy.byGroup[group]={deny:['recall_memory']};
  assert.ok(!resolve().has('profile_lookup'));
  await assert.rejects(invocation.invoke({groupId:group,triggers,allowed:()=>true,
    signal:AbortSignal.timeout(1000)}),{code:'INVALID_MAIN_SCHEMA'});
  delete policy.byGroup[group];
  policy.byModel.model={deny:['profile_lookup']};
  assert.ok(!resolve().has('profile_lookup'));
});

test('acknowledged self re-read reuses its worker and drops an answer if evidence is withdrawn during writing',async t=>{
  const root=profileDir();
  seed(root,group,user,'喜欢浅烘');
  const config=profileConfig();
  const sent=[],turns=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(request){
    if(request.role==='interest')return {text:'{"reply":true,"reason":"直接请求","needRag":true}'};
    const data=JSON.parse(request.content);
    turns.push({data,tools:request.tools?.map(t=>t.name)});
    if (!data.toolFeedback) return tool('profile_read',{target:'me'});
    profiles.withdraw(group,'event-'+user);
    return {text:'{"text":"过时的答复"}'};
  }}});
  const profiles=new ProfileManager(root,config.profileRefresh,models,{
    host:()=>bot,groups:()=>[group],changed:()=>{},report:()=>{},
  });
  const bot=new Harness(config,{models,profiles,profileEnabled:()=>true,
    output:{async send(reply){sent.push(reply);}}});
  t.after(async()=>{await bot.stop();profiles.stop();});
  bot.receive({...message('read','重新读取我的画像'),mentionedBot:true});
  await bot.flush();
  assert.equal(turns.length,2);
  assert.equal(turns[0].data.followUp,true);
  assert.ok(turns[0].tools.includes('profile_read'));
  assert.equal(turns[1].tools,undefined);
  assert.equal(turns[1].data.profile,undefined);
  assert.deepEqual(turns[1].data.toolFeedback,{name:'profile_read',data:{
    status:'current',subject:'self',guidance:{traits:['喜欢研究饮品','喜欢浅烘']},
  }});
  assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  assert.match(sent[1].segments[0].text,/没能确认/);
  assert.doesNotMatch(JSON.stringify(sent),/过时的答复|饮品|浅烘/);
});
