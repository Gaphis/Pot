import {modelReply} from './tool-fixtures.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import { profileConfig, profileDir } from './profile-fixtures.mjs';
import {setImmediate as tick} from 'node:timers/promises';
import {GroupProfiles,sourceKey,hash} from '../../bin/admin/profile-store.js';
import {BridgeError} from '../../bin/bridge/protocol.js';
import {ProfileManager,refreshTarget} from '../../bin/admin/profiles.js';
import {memberKey} from '../../bin/admin/members.js';
import {configSchema} from '../../bin/harness/contracts.js';
import {applyProfile,emptyProfile} from '../../bin/harness/profile.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {Controller} from '../../bin/admin/controller.js';
import {ModelContexts} from '../../bin/admin/model-contexts.js';
import {translate,QQGateway} from '../../bin/plugin/qq/gateway.js';
const config=profileConfig();
const group='qq:123:group:G';
const now=Date.now(), six=6*3600000;
const uid='member-A';
const key=memberKey(group,uid);
const input=(id,text='我喜欢手冲咖啡',userId=uid,groupId=group)=>({id:String(id),text,groupId,userId,attachments:[],timestamp:now});
const fact=(source='s1',excerpt='我喜欢手冲咖啡')=>({kind:'interest',topic:'咖啡',text:'喜欢手冲咖啡',evidence:[{source,excerpt}]});
const result=(facts=[fact()],summary=[0],retired=[])=>JSON.stringify({schemaVersion:1,facts,summary,retired});

test('legacy profile settings migrate only the group mention limit, with no global budget or cooldown',()=>{
  const parse=raw=>configSchema.shape.profileRefresh.parse(raw);
  const legacy={hours:6,recentDays:5,retentionDays:7,dailyCalls:3,mergeSeconds:60,cooldownMinutes:30};
  assert.deepEqual(parse(legacy),{hours:6,recentDays:5,retentionDays:7,mentionDailyRequests:3});
  assert.equal(parse({...legacy,mentionDailyRequests:0}).mentionDailyRequests,0);
  assert.equal(parse(undefined).mentionDailyRequests,8);
});

test('a delayed legacy hint wakes on reopen, independent of a revoked group command',t=>{
  const base=profileDir();
  let store=new GroupProfiles(base,group,6,7);
  t.after(()=>store.close());
  const msg=input('old');
  store.append(msg,undefined,now);
  store.hint(msg,now+six);
  store.observeRole('moderator','admin');
  store.requestMention(key,now,memberKey(group,'moderator'),sourceKey(group,'cmd'),1);
  store.close();
  store=new GroupProfiles(base,group,6,7);
  const at=Date.now();
  assert.equal(store.due(at).key,key);
  const work=store.prepare(key,at);
  assert.equal(work.actor,undefined);
  store.observeRole('moderator','member');
  assert.equal(store.due(at).key,key);
  assert.deepEqual(store.detail(key).requested,['hint']);
  assert.equal(store.commit(work,result(),at),'published');
  assert.equal(store.detail(key).pending,0);
});

test('profile schedule uses a lightweight index and rebuilds it from old member records after restart',t=>{
  const base=profileDir();
  let store=new GroupProfiles(base,group,6,7);
  t.after(()=>store.close());
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout,2000);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
  for(let i=0;i<30;i++)store.append(input(i,'我喜欢手冲咖啡','user-'+i),undefined,now);
  const target=memberKey(group,'user-21');
  store.request(target,'manual',now);
  store.close();
  store=new GroupProfiles(base,group,6,7);
  t.mock.method(store,'all',()=>assert.fail('poll loaded all member records'));
  const load=t.mock.method(store,'load');
  assert.equal(store.due(now).key,target);
  assert.equal(store.due(now,false),undefined);
  assert.equal(store.list().length,30);
  assert.equal(load.mock.callCount(),0);
  assert.equal(store.remove(target,0),true);
  assert.equal(store.due(now),undefined);
  assert.equal(store.list().length,29);
});

test('6 hour cursors and evidence are scoped by account, group and member, survive restart and handle correction',t=>{
  const base=profileDir(), b='qq:123:group:B';
  let store=new GroupProfiles(base,group,6,7);
  const other=new GroupProfiles(base,b,6,7);
  t.after(()=>{store.close();other.close();});
  assert.equal(store.append(input(1),undefined,now),true);
  assert.equal(store.append(input(1),undefined,now),false);
  store.append(input(1,'duplicate','B'),undefined,now);
  store.append(input(2,'另一个人的消息','B'),undefined,now);
  other.append(input(1,'elsewhere',uid,b),undefined,now);
  assert.equal(store.due(now+six-1),undefined);
  assert.equal(store.due(now+six).time,now+six);
  const w=store.prepare(key,now+six);
  assert.equal(JSON.parse(w.input).stats.messages,1);
  assert.doesNotMatch(w.input,/elsewhere|另一个人|member-A/);
  store.append(input(3,'我现在改喝中烘了'),undefined,now+six);
  assert.equal(store.commit(w,result(),now+six),'published');
  assert.equal(store.commit(w,result(),now+six),'stale');
  assert.equal(store.detail(key).pending,1);
  assert.equal(store.detail(key).cursor,1);
  assert.equal(store.detail(key).due,now+2*six);
  assert.match(store.read(uid,1,''),/手冲咖啡/);
  assert.equal(other.read(uid,1,''),undefined);
  assert.equal(other.request(key,'manual',now),false);
  const file=join(base,'groups',hash(group),'members',key+'.md');
  assert.equal(readFileSync(file,'utf8'),store.detail(key).markdown);
  assert.equal(statSync(file).mode&0o077,0);
  store.close();rmSync(file);
  store=new GroupProfiles(base,group,6,7);
  assert.ok(existsSync(file));
  const update=store.prepare(key,now+2*six);
  assert.deepEqual(JSON.parse(update.input).utterances,[{source:'s1',text:'我现在改喝中烘了'}]);
  const fact2={...fact('s1','改喝中烘'),text:'改喝中烘'};
  const correction={ref:'C01',reason:'corrected',evidence:{source:'s1',excerpt:'改喝中烘'}};
  assert.throws(()=>store.commit(update,result([fact2]),now+2*six),{code:'PROFILE_INVALID'});
  assert.equal(store.detail(key).cursor,1);
  store.commit(update,result([fact2],[0],[correction]),now+2*six);
  assert.equal(store.detail(key).revision,2);
  assert.doesNotMatch(readFileSync(file,'utf8'),/手冲/);
  assert.equal(store.revise(key,1,'C02','stale'),false);
  assert.equal(store.revise(key,2,'C02','用户纠正'),true);
  assert.match(store.read(uid,1,''),/用户纠正/);
  assert.equal(store.revise(key,3,'C02'),true);
  assert.equal(store.read(uid,1,''),undefined);
  assert.equal(store.remove(key,4),true);
  assert.equal(existsSync(file),false);
  assert.equal(other.detail(memberKey(b,uid)).pending,1);
});

test('a multi-part refresh is resumable and atomic, excludes forwards, rejects fabricated or cross-batch citations',t=>{
  const base=profileDir();
  let s=new GroupProfiles(base,group,6,7);
  t.after(()=>s.close());
  for(let i=0;i<31;i++)s.append(input(i),undefined,now);
  s.append({...input('forward','〔合并转发〕'),embedded:[{text:'bogus',path:'1',kind:'message'}]},undefined,now);
  const w=s.prepare(key,now+six);
  assert.equal(w.events.length,25);
  assert.equal(w.draft.stats.forwardOnly,1);
  assert.doesNotMatch(w.input,/bogus/);
  assert.throws(()=>applyProfile(emptyProfile(),w.events,result([fact('s26')])));
  assert.throws(()=>applyProfile(emptyProfile(),w.events,result([fact('s1','另一个人')])));
  assert.equal(s.commit(w,result(),now+six),'partial');
  assert.equal(s.detail(key).revision,0);
  s.close();s=new GroupProfiles(base,group,6,7);
  const part=s.prepare(key,now+six);
  assert.equal(part.events.length,6);
  assert.equal(part.events[0].seq,26);
  assert.equal(s.commit(part,result([{keep:'C01'}]),now+six),'published');
  assert.equal(s.detail(key).cursor,32);
  assert.equal(s.request(key,'manual',now+six),false);
  s.append(input(99),undefined,now+six);
  const old=s.prepare(key,now+six);
  s.withdraw('0');
  assert.equal(s.read(uid,1,''),undefined);
  assert.equal(s.commit(old,result(),now+six),'stale');
});

test('profile evidence redacts recognizable credentials before SQLite and model input while keeping ordinary prose',t=>{
  const store=new GroupProfiles(profileDir(),group,6,7);
  t.after(()=>store.close());
  const secrets=['Bearer abcdefghijklmnopqrstuvwxyz','github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
    'access_token=abcdefghijklmnop','app_secret=abcdefghijklmnop','token=x','"api_key":"tiny"',
    '-----BEGIN OPENSSH PRIVATE KEY-----'];
  store.append(input('secret','普通 token 预算和 "token" 字段 '+secrets.join(' ')),undefined,now);
  const work=store.prepare(key,now+six);
  assert.match(JSON.parse(work.input).utterances[0].text,/普通 token 预算/);
  for(const secret of secrets)assert.ok(!work.input.includes(secret));
  const raw=store.db.prepare('SELECT body FROM events WHERE source=?').get(sourceKey(group,'secret')).body;
  for(const secret of secrets)assert.ok(!raw.includes(secret));
});

test('withdraw rolls back the event and draft together if publishing the invalidation fails',t=>{
  const store=new GroupProfiles(profileDir(),group,6,7);
  t.after(()=>store.close());
  for(let i=0;i<26;i++)store.append(input(i),undefined,now);
  const first=store.prepare(key,now+six);
  assert.equal(store.commit(first,result(),now+six),'partial');
  store.db.exec(`CREATE TRIGGER fail_withdraw BEFORE INSERT ON members WHEN new.key='${key}'
    BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;`);
  assert.throws(()=>store.withdraw('0'),/synthetic failure/);
  store.db.exec('DROP TRIGGER fail_withdraw');
  assert.equal(store.db.prepare('SELECT body FROM events WHERE source=?').get(sourceKey(group,'0')).body,input(0).text);
  assert.ok(store.detail(key).draft);
  store.withdraw('0');
  assert.equal(store.db.prepare('SELECT body FROM events WHERE source=?').get(sourceKey(group,'0')).body,'');
  assert.equal(store.detail(key).draft,undefined);
});

test('malformed or impossible member progress is retained, removed from scheduling and cannot be overwritten',t=>{
  const base=profileDir();
  let store=new GroupProfiles(base,group,6,7);
  store.append(input('good'),undefined,now);
  const brokenUser='broken-user',broken=memberKey(group,brokenUser),raw='{not valid json';
  const impossible=memberKey(group,'impossible-user');
  const invalid=JSON.parse(store.db.prepare('SELECT state FROM members WHERE key=?').get(key).state);
  Object.assign(invalid,{key:impossible,name:'#invalid',seq:0,done:1});
  store.db.prepare('INSERT INTO members VALUES(?,?)').run(broken,raw);
  store.db.prepare('INSERT INTO members VALUES(?,?)').run(impossible,JSON.stringify(invalid));
  store.close();
  store=new GroupProfiles(base,group,6,7);
  assert.equal(store.corruptCount,2);
  assert.equal(store.list().length,1);
  assert.equal(store.detail(key).pending,1);
  assert.equal(store.db.prepare('SELECT state FROM members WHERE key=?').get(broken).state,raw);
  assert.equal(store.append(input('blocked','不能覆盖',brokenUser),undefined,now),false);
  assert.equal(store.db.prepare('SELECT state FROM members WHERE key=?').get(broken).state,raw);
  assert.equal(store.db.prepare('SELECT 1 FROM events WHERE source=?').get(sourceKey(group,'blocked')),undefined);
  store.close();
  const manager=new ProfileManager(base,config.profileRefresh,{ready:true,roleReady:()=>true},
    {host:()=>undefined,groups:()=>[group],changed:()=>{},report:()=>{}});
  t.after(()=>manager.stop());
  manager.sync();
  assert.equal(manager.list(group).length,1);
  assert.match(manager.snapshot().warning,/2 条成员画像记录损坏.*隔离/);
});

test('a state corrupted after startup is evicted from the active profile schedule before new traffic',t=>{
  const store=new GroupProfiles(profileDir(),group,6,7);
  t.after(()=>store.close());
  const victim='runtime-corrupt',victimKey=memberKey(group,victim);
  store.append(input('victim','原始发言',victim),undefined,now);
  assert.ok(store.db.prepare('SELECT 1 FROM profile_queue WHERE key=?').get(victimKey));
  store.db.prepare('UPDATE members SET state=? WHERE key=?').run('{broken at runtime',victimKey);
  assert.equal(store.detail(victimKey),undefined);
  assert.equal(store.corruptCount,1);
  assert.equal(store.db.prepare('SELECT 1 FROM profile_queue WHERE key=?').get(victimKey),undefined);
  assert.equal(store.append(input('later','不能重建',victim),undefined,now),false);
  assert.equal(store.db.prepare('SELECT state FROM members WHERE key=?').get(victimKey).state,'{broken at runtime');
});

test('ready profile requests outrank old periodic work and take turns between draft slices',t=>{
  const store=new GroupProfiles(profileDir(),group,6,7);
  t.after(()=>store.close());
  const user=id=>memberKey(group,id);
  const due=now+six;
  store.append(input('ordinary','ordinary','ordinary'),undefined,now);
  const hint=input('hint','我喜欢手冲咖啡','hint');
  store.append(hint,undefined,now+10);
  store.hint(hint,due+1000);
  assert.equal(store.due(due+500).key,user('ordinary'));
  assert.equal(store.due(due+1000).key,user('hint'));
  for(let i=0;i<30;i++)store.append(input(i),undefined,due);
  store.append(input('next','我喜欢手冲咖啡','next'),undefined,due);
  store.observeRole('owner','owner');
  store.request(key,'manual',due+2000);
  store.request(user('next'),'admin',due+2100,user('owner'));
  assert.equal(store.due(due+2200).key,key);
  assert.equal(store.commit(store.prepare(key,due+2200),result(),due+2300),'partial');
  assert.equal(store.due(due+2400).key,user('next'));
  store.observeRole('owner','member');
  assert.equal(store.due(due+2500).key,key);
  assert.deepEqual(store.detail(user('next')).requested,[]);
});

test('late profile hints cover only their source and a newer suggestion is ready immediately after publication',t=>{
  const store=new GroupProfiles(profileDir(),group,6,7);
  t.after(()=>store.close());
  const a=input('a'),b=input('b'),c=input('c');
  store.append(a,undefined,now);
  const first=store.prepare(key,now);
  store.append(b,undefined,now+100);
  store.hint(a,now+200);
  assert.equal(store.commit(first,result(),now+300),'published');
  assert.deepEqual(store.detail(key).requested,[]);
  assert.equal(store.detail(key).pending,1);
  const second=store.prepare(key,now+400);
  store.append(c,undefined,now+500);
  store.hint(c,now+600);
  store.hint(b,now+700);
  assert.equal(store.commit(second,result([{keep:'C01'}]),now+800),'published');
  assert.deepEqual(store.detail(key).requested,['hint']);
  assert.equal(store.due(now+800).key,key);
});

test('only current trusted outer owner/admin role can issue a refresh command for a single verified target',()=>{
  const m=input(1,'更新我的画像');
  for(const role of ['admin','owner']){
    assert.equal(refreshTarget(m,{role}),uid);
    assert.equal(refreshTarget(input(2,'刷新画像 <@U2>'),{role,targets:['U2']}),'U2');
    assert.equal(refreshTarget(input(2,'更新我的画像'),{role,targets:['U2']}),undefined);
    assert.equal(refreshTarget(input(2,'刷新画像 <@all>'),{role,ambiguousTarget:true}),undefined);
    assert.equal(refreshTarget(input(2,'刷新画像'),{role,targets:['a','b']}),undefined);
    assert.equal(refreshTarget({...m,embedded:[{}]},{role}),undefined);
    assert.equal(refreshTarget({...m,groupId:'qq:123:friend:A'},{role}),undefined);
  }
  for(const role of ['member',undefined,'other'])assert.equal(refreshTarget(m,{role}),undefined);
});

const inspectSet={source:1, images:'all', intent:'character'};
async function instance(t,opts={}) {
  const base=profileDir(),requests=[],sent=[];
  const provider={async complete(req){
    const data=req.role==='vision'?req.content:JSON.parse(req.content);
    requests.push({role:req.role,data,image:req.imageSha256});
    if(opts.respond){const answer=await opts.respond(req,data);if(answer)return answer;}
    if(req.role==='mention')return {text:'{"summary":"","sourceIds":[]}'};
    if(req.role==='interest') {
      const id=data.triggerIds?.at(-1) ?? data.triggers?.at(-1)?.id;
      return {text:JSON.stringify({reply:true,needRag:false,reason:'直接请求',imageQuery:opts.choices?.[id]})};
    }
    if(req.role==='memory')return {text:result()};
    if(req.role==='main')return {text:'{"text":"ok"}'};
    if(req.role==='vision')return {text:'原图',samples:1};
    if(req.role==='detail')return {text:'{"status":"candidate","label":"示例角色","basis":"游戏标题可见"}'};
    throw Error('unexpected call');
  }};
  const conf={...config,profileRefresh:{...config.profileRefresh,...opts.settings}};
  const models=new ModelRouter(conf,'deepseek',{deepseek:provider},undefined,opts.selection);
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('Test');});
  t.mock.method(QQGateway.prototype,'send',async reply=>{
    sent.push(reply);
    return opts.receipt?.(reply);
  });
  const cache=opts.images?.(base,models);
  const contexts=opts.persistContexts ? new ModelContexts(join(base,'model-context'),7) : undefined;
  const configFile=opts.editable ? join(base,'harness.json') : undefined;
  if(configFile)writeFileSync(configFile,JSON.stringify({profileRefresh:conf.profileRefresh}));
  const panel=new Controller({config:conf,configFile,file:join(base,'admin.local.json'),models,
    allowSend:true,initialUrl:'ws://127.0.0.1:6700',images:cache,perPeer:true,web:opts.web,draw:opts.draw,contexts,webAgent:opts.webAgent});
  t.after(async()=>{await panel.shutdown();cache?.close();});
  await panel.action('qq-connect',{appId:'123',appSecret:'test-only-fixture'});
  function push(id,content,extra={},kind='GROUP_AT_MESSAGE_CREATE',room='G'){
    const frame=translate('123',kind,{id:String(id),timestamp:new Date().toISOString(),author:{member_openid:uid,member_role:'member'},
      content,group_openid:room,...extra});
    assert.ok(frame);
    hooks.receive(frame.peer,frame.message,frame.images,frame.sender);
  }
  async function mode(read,reply,id='G',kind='group'){await panel.action('qq-mode',{kind,id,appId:'123',read,reply});}
  push('discover','pre-consent');
  return {panel,base,requests,sent,push,mode,cache,models,provider};
}

test('revoking QQ read access removes both saved model histories and rotates their IDs',async t=>{
  const {panel,mode,push,base}=await instance(t,{persistContexts:true});
  await mode(true,true);
  push(1,'first turn');
  await panel.live.flush();
  const groupId='qq:123:group:G';
  const ids=()=>[panel.live.gateHistories.get(groupId).cacheSessionId,panel.live.mainHistories.get(groupId).cacheSessionId];
  const previous=ids();
  await panel.contexts.flush();
  assert.equal(panel.snapshot().contextWarning,undefined);
  await mode(false,false);
  const disk=new ModelContexts(join(base,'model-context'),7);
  for(const role of ['main','interest'])assert.equal(disk.open(groupId,role).stats().retained,0);
  await mode(true,true);
  push(2,'new turn');
  await panel.live.flush();
  assert.ok(ids().every(id=>!previous.includes(id)));
});

test('read-only groups update profiles and suppress all messages, unauthorized commands and duplicate refreshes',async t=>{
  const {panel,mode,push,sent,requests}=await instance(t);
  await mode(true,false);
  push(1,'我喜欢手冲咖啡');
  await panel.live.flush();
  push(2,'更新我的画像');
  push(3,'更新我的画像',{author:{member_openid:uid}});
  await tick();
  assert.equal(requests.filter(r=>r.role==='memory').length,0);
  const admin={author:{member_openid:'moderator',member_role:'admin'},mentions:[{member_openid:uid}]};
  push(4,'刷新画像 <@member-A>',admin);
  push(4,'刷新画像 <@member-A>',admin);
  await tick();await panel.live.flush();
  assert.deepEqual(requests.map(r=>r.role),['interest','memory']);
  assert.equal(sent.length,0);
  const d=panel.snapshot().dialogues[0];
  assert.equal(d.profiles.length,1);
  assert.equal(d.profiles[0].revision,1);
  assert.match(panel.profileDetail({group:d.key,key}).markdown,/咖啡/);
  await mode(true,true);
  push(5,'想问个问题');
  await panel.live.flush();
  assert.equal(sent.length,1);
  assert.match(requests.at(-1).data.profile,/手冲/);
  await mode(false,true);
  const before=panel.snapshot().counts.received;
  push(6,'不能读取');
  await panel.live.flush();
  assert.equal(panel.snapshot().counts.received,before);
  assert.equal(panel.snapshot().dialogues[0].profiles.length,0);
  await assert.rejects(panel.action('profile-refresh',{group:d.key,key}));
  await mode(true,false);
  const v=panel.snapshot().dialogues[0].profiles[0];
  assert.equal(v.pending,1);
});

test('automatic hints and admin panel refreshes run immediately even with @ disabled and a broken legacy ledger',async t=>{
  const {panel,base,push,mode,requests,sent}=await instance(t,{settings:{mentionDailyRequests:0},respond:(req,data)=>{
    if(req.role==='interest')return {text:'{"reply":false,"needRag":false,"profileHints":[0,0,8]}'};
    if(req.role==='memory' && data.previous.revision)return {text:result([{keep:'C01'}])};
  }});
  await mode(true,false);
  const legacy=join(base,'memory','quota.json');
  writeFileSync(legacy,'unreadable legacy quota');
  push(1,'我喜欢手冲咖啡',{},'GROUP_MESSAGE_CREATE');
  push(2,'我喜欢手冲咖啡',{author:{member_openid:'B'}},'GROUP_MESSAGE_CREATE');
  await panel.live.flush();await tick();await panel.live.flush();
  const rows=panel.snapshot().dialogues[0].profiles;
  assert.equal(rows.find(x=>x.key===key).revision,1);
  assert.equal(rows.find(x=>x.key!==key).revision,0);
  assert.equal(requests.filter(r=>r.role==='memory').length,1);
  // An ordinary mention containing a preference is still an autonomous hint.
  push(3,'我喜欢手冲咖啡');
  await panel.live.flush();await tick();await panel.live.flush();
  assert.equal(panel.profileDetail({group:hash(group),key}).revision,2);
  const b=memberKey(group,'B');
  await panel.action('profile-refresh',{group:hash(group),key:b});
  await tick();await panel.live.flush();
  assert.equal(panel.profileDetail({group:hash(group),key:b}).pending,0);
  assert.equal(requests.filter(r=>r.role==='memory').length,3);
  assert.equal(readFileSync(legacy,'utf8'),'unreadable legacy quota');
  assert.equal(panel.snapshot().profileRefresh.warning,'');
  assert.equal(sent.length,0);
});

test('a foreground turn cannot starve a manual profile update in another room',async t=>{
  const {panel,push,mode,requests}=await instance(t);
  await mode(true,false);
  push('discover-B','unread',{},'GROUP_MESSAGE_CREATE','B');
  await mode(true,false,'B');
  push('a','我喜欢手冲咖啡',{},'GROUP_MESSAGE_CREATE');
  push('b','我喜欢手冲咖啡',{},'GROUP_MESSAGE_CREATE','B');
  const target={group:hash('qq:123:group:B'),key:memberKey('qq:123:group:B',uid)};
  assert.ok(panel.live.busy);
  await panel.action('profile-refresh',target);
  await tick();
  await panel.live.background.idle();
  assert.equal(requests.filter(r=>r.role==='memory').length,1);
  assert.equal(panel.profileDetail(target).revision,1);
  assert.equal(panel.profileDetail({group:hash(group),key}).revision,0);
});

test('only accepted group mention refreshes count, separately per requester and room, through restart until Shanghai midnight',t=>{
  const base=profileDir(),other='qq:123:group:B';
  let store=new GroupProfiles(base,group,6,7);
  const second=new GroupProfiles(base,other,6,7);
  t.after(()=>{store.close();second.close();});
  const start=Date.parse('2026-12-23T23:59:59+08:00');
  const request=(room,actor,id,time=start)=>room.requestMention(memberKey(room.group,uid),time,
    memberKey(room.group,actor),sourceKey(room.group,id),1);
  for(const room of [store,second]){
    room.observeRole('owner','owner');
    room.observeRole('admin','admin');
    assert.equal(request(room,'owner','empty'),false);
    room.append(input(1,'我喜欢手冲咖啡',uid,room.group),undefined,start);
    assert.equal(request(room,'nobody','rejected'),false);
    assert.equal(request(room,'owner','first'),true);
    assert.equal(request(room,'admin','merged'),'duplicate');
  }
  assert.equal(store.commit(store.prepare(key,start),result(),start),'published');
  store.close();store=new GroupProfiles(base,group,6,7);
  store.append(input(2),undefined,start);
  assert.equal(request(store,'owner','first'),'duplicate');
  assert.equal(request(store,'owner','second'),'limited');
  assert.equal(store.due(start),undefined);
  assert.equal(request(store,'admin','third'),true);
  assert.equal(store.commit(store.prepare(key,start),result([{keep:'C01'}]),start),'published');
  store.append(input(3),undefined,start);
  assert.equal(request(store,'owner','fourth',start+1000),true);
});

test('only genuine @ refresh commands use the limit, with no impact on manual or periodic work',async t=>{
  const start=Date.parse('2026-12-23T09:00:00+08:00');
  t.mock.timers.enable({apis:['Date'],now:start});
  const {panel,push,mode,requests}=await instance(t,{settings:{mentionDailyRequests:0},editable:true,
    respond:(r,data)=>r.role==='memory' && data.previous.revision ? {text:result([{keep:'C01'}])}:undefined});
  await mode(true,false);
  const target={group:hash(group),key};
  const admin={author:{member_openid:uid,member_role:'admin'}};
  const run=async()=>{await tick();await panel.live.flush();};
  push('a','我喜欢手冲咖啡');
  push('blocked','更新我的画像',admin);
  await run();
  assert.deepEqual(panel.profileDetail(target).requested,[]);
  assert.equal(panel.profileDetail(target).pending,1);
  assert.equal(requests.filter(r=>r.role==='memory').length,0);
  await panel.action('profile-refresh',target);
  await run();
  assert.equal(panel.profileDetail(target).revision,1);
  push('b','我喜欢手冲咖啡');
  push('target','刷新画像 <@member-A>',{author:{member_openid:'moderator',member_role:'owner'},
    mentions:[{member_openid:uid}]},'GROUP_MESSAGE_CREATE');
  await run();
  assert.equal(panel.profileDetail(target).pending,1);
  t.mock.timers.setTime(start+six);
  panel.profiles.tick();
  await run();
  assert.equal(panel.profileDetail(target).revision,2);
  push('c','我喜欢手冲咖啡');
  push('no-at','更新我的画像',admin,'GROUP_MESSAGE_CREATE');
  await run();
  assert.equal(panel.profileDetail(target).revision,3);
  await panel.action('profile-limit',{previous:0,next:1});
  push('d','我喜欢手冲咖啡');
  push('ok','更新我的画像',admin);
  await run();
  assert.equal(panel.profileDetail(target).revision,4);
  push('e','我喜欢手冲咖啡');
  push('over','更新我的画像',admin);
  await run();
  assert.equal(panel.profileDetail(target).pending,1);
  assert.equal(panel.snapshot().profileRefresh.warning,'');
  assert.equal(requests.filter(r=>r.role==='memory').length,4);
});

test('one group @ command covers every slice and model retry of a large refresh',async t=>{
  let attempts=0;
  const {panel,push,mode}=await instance(t,{settings:{mentionDailyRequests:1},respond:(req,data)=>{
    if(req.role==='memory'){
      if(++attempts===1)return {text:'invalid'};
      if(data.previous.facts.length)return {text:result([{keep:'C01'}])};
    }
  }});
  await mode(true,false);
  for(let i=0;i<26;i++)push(i,'我喜欢手冲咖啡',{},'GROUP_MESSAGE_CREATE');
  await panel.live.flush();
  const admin={author:{member_openid:'admin',member_role:'admin'},mentions:[{member_openid:uid}]};
  push('cmd','刷新画像 <@member-A>',admin);
  for(let i=0;i<4;i++){await tick();await panel.live.flush();}
  const target={group:hash(group),key};
  assert.equal(attempts,3);
  assert.equal(panel.profileDetail(target).cursor,26);
  push('fresh','我喜欢手冲咖啡');
  push('blocked','刷新画像 <@member-A>',admin);
  await tick();await panel.live.flush();
  assert.equal(attempts,3);
  assert.equal(panel.profileDetail(target).pending,1);
});

test('permissions persist across restart and remain separate for private and group conversations',async t=>{
  const {panel,base,mode,push,sent,models}=await instance(t);
  await mode(true,false);
  push(1,'hello');
  push('dm0','dm',{author:{user_openid:'G'}},'C2C_MESSAGE_CREATE');
  await mode(true,true,'G','friend');
  push('dm1','private',{author:{user_openid:'G'}},'C2C_MESSAGE_CREATE');
  await panel.live.flush();
  assert.equal(sent.length,1);
  assert.equal(sent[0].groupId,'qq:123:friend:G');
  await panel.disconnect();
  const restored=new Controller(config,join(base,'admin.local.json'),models,true,'ws://127.0.0.1:6700',false,undefined,true);
  await restored.action('qq-connect',{appId:'123',appSecret:'test-only-fixture'});
  try{
    const ds=restored.snapshot().dialogues;
    assert.equal(ds.length,2);
    assert.equal(ds.find(d=>d.kind==='group').reply,false);
    assert.equal(ds.find(d=>d.kind==='friend').reply,true);
    assert.notEqual(ds[0].profiles[0].key,ds[1].profiles[0].key);
  }finally{await restored.disconnect();}
});

import { ImageCache } from '../../bin/admin/images.js';
function images(base,models) {
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  return new ImageCache(join(base,'files'),config.imageCache,models,async()=>bytes);
}
const picture={url:'https://multimedia.nt.qq.com.cn/download?rkey=private',content_type:'image/png'};
const scene=(...ext)=>({message_scene:{ext:[...ext,'auth_token=private']}});
test('direct @ overtakes an ordinary picture, resolves ref_msg_idx and reuses same-question detailed vision',async t=>{
  const {panel,requests,push,mode,cache}=await instance(t,{images,choices:{
    ask:{...inspectSet,position:'right'},ask2:{...inspectSet,position:'right'},
    ask3:{...inspectSet,position:'left'},ask4:inspectSet,
  }});
  await mode(true,true);
  push('photo','',{...scene('msg_idx=A=='),attachments:[picture]},'GROUP_MESSAGE_CREATE');
  push('ask','右边的角色是谁？',{...scene('ref_msg_idx=A=='),message_type:103});
  await panel.live.flush();
  const detail=requests.find(r=>r.role==='detail');
  const main=requests.find(r=>r.role==='main' && r.data.triggerIds.includes('ask'));
  assert.equal(requests[0].role,'interest');
  assert.deepEqual(requests.filter(r=>r.role==='interest').map(r=>r.data.triggerIds),[['ask'],['photo']]);
  assert.equal(requests.filter(r=>r.role==='vision').length,1);
  assert.equal(requests.find(r=>r.role==='vision').image,detail.image);
  assert.equal(detail.data.position,'right');
  assert.equal(main.data.imageDetail.label,'示例角色');
  assert.equal(main.data.messages.at(-1).replyToId,'photo');
  assert.doesNotMatch(JSON.stringify(requests),/auth_token|private|A==|rkey/);
  push('ask2','右边的角色是谁？',{...scene('ref_msg_idx=other'),message_type:103,msg_elements:[{msg_idx:'A==',content:'[图片]'}]});
  await panel.live.flush();
  assert.equal(cache.snapshot().detailHits,1);
  assert.equal(requests.filter(r=>r.role==='detail').length,1);
  push('ask3','左边的是谁？',scene('ref_msg_idx=A=='));
  await panel.live.flush();
  assert.equal(requests.filter(r=>r.role==='detail').length,2);
  assert.equal(panel.snapshot().usage.session.rows.find(r=>r.role==='detail').calls,2);
  push('ask4','图中是谁？',scene('ref_msg_idx=not-in-this-room'));
  await panel.live.flush();
  assert.equal(requests.at(-1).data.imageDetail.status,'missing');
  assert.equal(requests.filter(r=>r.role==='detail').length,2);
});
test('gate skips and read-only conversation never run a detailed lookup; no cross-room index fallback',async t=>{
  const {panel,requests,push,mode,sent}=await instance(t,{images,choices:{1:inspectSet,3:inspectSet,4:'clarify'}});
  await mode(true,false);
  push(1,'这是谁？',{...scene('msg_idx=privateIndex'),attachments:[picture]});
  await panel.live.flush();
  assert.deepEqual(requests.map(r=>r.role),['vision','interest']);
  assert.equal(sent.length,0);
  push(2,'discover',{},undefined,'other');
  await mode(true,true,'other');
  push(3,'图中是谁？',scene('ref_msg_idx=privateIndex'),undefined,'other');
  await panel.live.flush();
  assert.equal(requests.at(-1).data.imageDetail.status,'missing');
  assert.equal(requests.filter(r=>r.role==='detail').length,0);
  push(4,'这张图是什么？',{attachments:[picture,picture]},undefined,'other');
  await panel.live.flush();
  assert.equal(requests.at(-1).data.imageDetail.status,'ambiguous');
  assert.equal(requests.filter(r=>r.role==='detail').length,0);
});
test('quoted attachment and explicit summaries both work, only silent vision when gate declines',async t=>{
  const {panel,requests,push,mode}=await instance(t,{images,choices:{2:inspectSet},respond:async(req,data)=>{
    if(req.role==='interest' && data.triggerIds.includes('1'))return {text:'{"reply":false,"needRag":false}'};
  }});
  await mode(true,true);
  const quote={message_type:103,msg_elements:[{msg_idx:'missing',attachments:[picture]}]};
  push('1','不用回，图里写了什么？',quote);
  await panel.live.flush();
  assert.deepEqual(requests.map(r=>r.role),['interest','vision']);
  push('2','请详细介绍这张图片',quote);
  await panel.live.flush();
  assert.equal(requests.filter(r=>r.role==='detail').length,1);
  assert.equal(requests.at(-1).data.imageDetail.path,'1');
  assert.equal(requests.at(-1).data.imageDetail.status,'candidate');
});

test('stopping read during an in-flight update cancels publication; disabled and duplicate commands cannot reactivate it',async t=>{
  const started=Promise.withResolvers(),resume=Promise.withResolvers();
  const {panel,requests,push,mode}=await instance(t,{respond:async req=>{
    if(req.role==='memory'){started.resolve();await resume.promise;}
  }});
  await mode(true,false);
  push(1,'我喜欢手冲咖啡');
  await panel.live.flush();
  await panel.action('profile-refresh',{group:hash(group),key});
  await tick(); // Keep the test loop alive until the unref'd worker kick.
  await started.promise;
  await mode(false,false);
  resume.resolve();
  await panel.live.flush();
  await mode(true,false);
  const d=panel.profileDetail({group:hash(group),key});
  assert.equal(d.revision,0);
  assert.equal(d.pending,1);
  assert.equal(requests.filter(r=>r.role==='memory').length,1);
});

test('switching a room from read-only to replies keeps its main history free of observed traffic', async t => {
  const {panel, push, mode, requests, sent} = await instance(t);
  const turn = async (id, text) => {
    push(id, text);
    await panel.live.flush();
  };
  await mode(true, false);
  await turn(1, '只读一');
  assert.equal(panel.snapshot().mainContexts.length, 0);
  await mode(true, true);
  await turn(2, '第一问');
  await mode(true, false);
  await turn(3, '只读二');
  await mode(true, true);
  await turn(4, '追问');
  assert.deepEqual(sent.map(r => r.replyToId), ['2', '4']);
  const data = role => requests.filter(r => r.role === role).at(-1).data;
  const texts = role => data(role).messages.map(m => m.text);
  assert.deepEqual(texts('interest'), ['只读一', '第一问', 'ok', '只读二', '追问']);
  assert.deepEqual(texts('main'), ['第一问', 'ok', '追问']);
  assert.deepEqual(data('main').triggerIds, ['4']);
  assert.equal(panel.snapshot().mainContexts[0].messages, 3);
  await mode(false, false);
  assert.equal(panel.snapshot().gateContexts.length, 0);
  assert.equal(panel.snapshot().mainContexts.length, 0);
  await mode(true, true);
  await turn(5, '重新开启');
  assert.deepEqual(texts('interest'), ['重新开启']);
  assert.deepEqual(texts('main'), ['重新开启']);
});

test('only a targeted image finding reaches the current main prompt when the original was skipped', async t => {
  const {panel, push, mode, requests} = await instance(t, {images, choices:{quote:inspectSet}, respond: async (req, data) => {
    if (req.role === 'interest' && data.triggerIds.includes('photo')) {
      return {text: '{"reply":false,"needRag":false}'};
    }
  }});
  await mode(true, true);
  push('photo', '无关闲聊', {...scene('msg_idx=origin'), attachments:[picture]}, 'GROUP_MESSAGE_CREATE');
  await panel.live.flush();
  push('quote', '查查来源', {message_type:103, msg_elements:[{msg_idx:'origin'}]});
  await panel.live.flush();
  push('next', '另一个问题');
  await panel.live.flush();
  const mains = requests.filter(r => r.role === 'main').map(r => r.data);
  assert.equal(mains.length, 2);
  assert.equal(mains[0].imageDetail.status, 'candidate');
  assert.equal(mains[1].imageDetail, undefined);
  assert.equal(requests.filter(r => r.role === 'detail').length, 1);
  assert.doesNotMatch(JSON.stringify(mains), /无关闲聊|auth_token|rkey/);
  assert.deepEqual(mains[1].messages.map(m => m.text), ['查查来源', '我去翻一下原图，看完回你。', 'ok', '另一个问题']);
});

test('local profile edits enforce the revision and deleting a profile leaves no stored facts', async t => {
  const {panel, push, mode, sent} = await instance(t);
  const target = {group:hash(group), key};
  await mode(true, false);
  push(1, '我喜欢手冲咖啡');
  await panel.live.flush();
  await panel.action('profile-refresh', target);
  await tick();
  await panel.live.flush();
  const first = panel.profileDetail(target);
  assert.equal(first.revision, 1);
  const change = {...target, revision:first.revision, ref:first.facts[0].ref};
  for (const text of ['换\n行','混入\u0001字符','尾部\r'])
    await assert.rejects(panel.action('profile-edit',{...change,text}),{name:'ZodError'});
  await panel.action('profile-edit', {...change, text:'偏好中烘'});
  await assert.rejects(panel.action('profile-edit', change));
  const second = panel.profileDetail(target);
  assert.match(second.markdown, /偏好中烘/);
  assert.doesNotMatch(second.markdown, /手冲咖啡/);
  await panel.action('profile-edit', {...change, revision:second.revision});
  const third = panel.profileDetail(target);
  assert.equal(third.facts.length, 0);
  await panel.action('profile-delete', {...target, revision:third.revision});
  assert.throws(() => panel.profileDetail(target));
  assert.equal(panel.snapshot().dialogues[0].profiles.length, 0);
  assert.equal(sent.length, 0);
});

function albumImages(base,models) {
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  return new ImageCache(join(base,'files'),config.imageCache,models,async source=>{
    const id = new URL(source.url).searchParams.get('n');
    if (id==='missing') throw Error('expired');
    return Buffer.concat([png,Buffer.from(id === 'copy' ? '1' : id)]);
  });
}
const album = numbers => ({message_type:103,msg_elements:[{attachments:numbers.map(n=>({
  ...picture, url:picture.url+'&n='+n
}))}]});
const albumResponse = (req,data) => {
  if (req.role==='detail' && Array.isArray(req.imageSha256)) {
    const items=Array.from({length:data.count},(_,i)=>({index:i+1,status:'candidate',label:'角色'+(i+1),basis:'特征'+i}));
    return {text:JSON.stringify({items:items.reverse()})};
  }
};
test('one five-image quote is inspected as a single ordered set for all observed role questions',async t=>{
  const {panel,push,mode,requests,sent,cache}=await instance(t,{images:albumImages,choices:{1:inspectSet,2:inspectSet,3:inspectSet,4:inspectSet},respond:albumResponse});
  await mode(true,true);
  const quote=album([1,2,3,4,5]);
  push(1,'这里面是什么角色',quote,'GROUP_MESSAGE_CREATE');
  await panel.live.flush();
  push(2,'<@123> 这里面都是什么角色',quote);
  await panel.live.flush();
  push(3,'<@123> 这里面都是什么角色',quote);
  await panel.live.flush();
  push(4,'<@123> 这是什么角色',quote);
  await panel.live.flush();
  const check=panel.snapshot().entries.live.filter(e=>e.check);
  assert.match(check[2].text,/复用结果/);
  assert.match(check[3].text,/模型核对 5 张/);
  assert.equal(check[3].check.items[4].label,'角色5');
  const gate=requests.filter(r=>r.role==='interest').at(-1);
  assert.deepEqual(gate.data.imageOptions,[{source:1,from:'quote',messageId:'4',count:5}]);
  const details=requests.filter(r=>r.role==='detail');
  const originals=requests.filter(r=>r.role==='vision').map(r=>r.image);
  assert.equal(originals.length,5);
  assert.equal(details.length,3);
  assert.equal(cache.snapshot().detailHits,1);
  assert.deepEqual(sent.map(r=>r.sequence),[1,2,1,2,1,2,1,2]);
  for(const r of details){
    assert.deepEqual(r.image,originals);
    assert.equal(r.data.count,5);
    assert.doesNotMatch(JSON.stringify(r.data),/123|rkey|private|http/);
  }
  for(const {data} of requests.filter(r=>r.role==='main')){
    assert.equal(data.imageDetail.status,'album');
    assert.deepEqual(data.imageDetail.items.map(x=>x.label),['角色1','角色2','角色3','角色4','角色5']);
    assert.ok(data.imageDetail.items.every((x,i)=>x.index===i+1 && x.path==='1'));
  }
  assert.ok(requests.filter(r=>r.role==='interest').every(r=>!JSON.stringify(r.data).includes('角色1')));
});

test('album details respect a selected index, missing files, duplicate bytes, cache boundaries and read-only mode',async t=>{
  const {panel,push,mode,requests,cache}=await instance(t,{images:albumImages,
    choices:{1:inspectSet,2:{...inspectSet,images:[3]},3:'clarify',4:inspectSet,6:inspectSet,7:inspectSet},
    respond:albumResponse});
  await mode(true,true);
  const quote=album([1,'missing',3,'copy']);
  push(1,'分别是什么角色？',quote);
  await panel.live.flush();
  const calls=()=>requests.filter(r=>r.role==='detail');
  assert.equal(calls()[0].image.length,2);
  const results=requests.at(-1).data.imageDetail.items;
  assert.deepEqual(results.map(x=>x.index),[1,2,3,4]);
  assert.equal(results[1].status,'missing');
  assert.equal(results[0].label,results[3].label);
  assert.notEqual(results[2].label,results[3].label);
  push(2,'第三张是什么角色？',quote);
  await panel.live.flush();
  assert.equal(calls()[1].image,calls()[0].image[1]);
  assert.equal(requests.at(-1).data.imageDetail.status,'candidate');
  push(3,'这张是什么角色？',quote);
  await panel.live.flush();
  assert.equal(requests.at(-1).data.imageDetail.status,'ambiguous');
  push(4,'都是什么角色',album([1,2,3,4,5,6,7,8,9]));
  await panel.live.flush();
  assert.equal(requests.findLast(r=>r.role==='main').data.imageDetail.status,'unavailable');
  assert.equal(calls().length,2);
  push(5,'discover',{},undefined,'G2');
  await mode(true,false,'G2');
  push(6,'分别是什么角色？',quote,undefined,'G2');
  await panel.live.flush();
  assert.equal(calls().length,2);
  await mode(true,true,'G2');
  push(7,'分别是什么角色？',quote,undefined,'G2');
  await panel.live.flush();
  assert.equal(calls().length,3);
  assert.equal(cache.snapshot().detailHits,0);
});

test('bad album numbering cannot attribute one candidate to a different image',async t=>{
  const {panel,push,mode,requests}=await instance(t,{images:albumImages,choices:{1:inspectSet},respond:req=>{
    if(req.role==='detail'){
      const row={index:1,status:'candidate',label:'错误编号',basis:'未核实'};
      return {text:JSON.stringify({items:[row,row]})};
    }
  }});
  await mode(true,true);
  push(1,'都是什么角色？',album([1,2]));
  await panel.live.flush();
  assert.equal(requests.findLast(r=>r.role==='main').data.imageDetail.status,'unavailable');
  assert.doesNotMatch(JSON.stringify(requests.at(-1).data),/错误编号/);
});

test('active groups resolve their QQ name once, separately from private IDs, model input and permissions',async t=>{
  const lookups=[];
  t.mock.method(QQGateway.prototype,'groupName',async id=>{
    lookups.push(id);
    return '同名小组';
  });
  const {panel,push,mode,requests}=await instance(t);
  await mode(true,true);
  push(1,'发现',{},undefined,'G2');
  await mode(true,false,'G2');
  push('dm','发现',{author:{user_openid:'G'}},'C2C_MESSAGE_CREATE');
  await mode(true,false,'G','friend');
  push(2,'你好');
  push(3,'在吗',{},undefined,'G2');
  await panel.live.flush();
  const dialogs=panel.snapshot().dialogues;
  assert.deepEqual(lookups,['G','G2']);
  assert.equal(dialogs.filter(d=>d.name==='同名小组').length,2);
  assert.equal(dialogs.find(d=>d.kind==='friend').name,undefined);
  assert.notEqual(dialogs[0].key,dialogs[1].key);
  assert.doesNotMatch(JSON.stringify(requests),/同名小组/);
});

test('quoted forward questions can cover an album, independent text with stickers does not ask which picture',async t=>{
  const {panel,push,mode,requests}=await instance(t,{images:albumImages,choices:{1:inspectSet,2:null},respond:albumResponse});
  await mode(true,true);
  push(1,'这是什么东西<@123>',album([1,2]));
  await panel.live.flush();
  assert.equal(requests.at(-1).data.imageDetail.status,'album');
  push(2,'〔表情包〕后面还有战力吗，该怎么打？',{attachments:album([3,4]).msg_elements[0].attachments},'GROUP_MESSAGE_CREATE');
  await panel.live.flush();
  assert.equal(requests.at(-1).data.imageDetail,undefined);
  assert.equal(requests.filter(r=>r.role==='detail').length,1);
});

test('quoting a sent bot message resolves the original album and selects its only post, without leaking the receipt',async t=>{
  const {references}=await import('../../bin/plugin/qq/references.js');
  let n=0;
  const {panel,push,mode,requests}=await instance(t,{
    images:albumImages,choices:{source:inspectSet,'follow-up':{...inspectSet,images:[2],intent:'text'}},receipt:reply=>({id:'answer-'+reply.replyToId,
      reference:references([], 'delivered-'+reply.replyToId).parent}),
    respond:(req,data)=>{
      if (req.role==='vision')return {text:['排行榜','社交平台帖子，作者在 X 写了一段说明','表情包'][n++]};
      if(req.role==='detail')return albumResponse(req,data);
    },
  });
  await mode(true,true);
  push('source','这是什么东西',album([1,2,3]));
  await panel.live.flush();
  const originals=requests.filter(r=>r.role==='vision').map(r=>r.image);
  const quote={message_type:103,msg_elements:[{msg_idx:'delivered-source',content:'ok'}]};
  push('follow-up','里面不是有个作者的x的说明吗',quote);
  await panel.live.flush();
  const main=requests.at(-1).data;
  assert.ok(main.messages.at(-2).isSelf);
  assert.ok(main.messages.at(-2).id.startsWith('#'));
  assert.equal(main.messages.at(-1).replyToId,main.messages.at(-2).id);
  assert.equal(main.imageDetail.status,'candidate');
  assert.equal(requests.filter(r=>r.role==='detail').at(-1).image,originals[1]);
  assert.doesNotMatch(JSON.stringify(requests),/delivered-source|quoteSourceId/);
  push('discover','新群',{},undefined,'other');
  await mode(true,true,'other');
  push('follow-up','里面不是有个作者的x的说明吗',quote,undefined,'other');
  await panel.live.flush();
  assert.equal(requests.at(-1).data.imageDetail.status,'missing');
  assert.equal(requests.filter(r=>r.role==='detail').length,2);
});

test('invalid Main responses record the failing stage and never reach QQ or the next main prompt',async t=>{
  const bad=['not-json','not-json','{"text":"partial","unexpected":1}','{"text":"partial","unexpected":1}'];
  const {panel,push,mode,requests,sent}=await instance(t,{respond:req=>{
    if(req.role==='main' && bad.length)return {text:bad.shift()};
  }});
  await mode(true,true);
  for(let i=1;i<=3;i++){push(i,'问'+i);await panel.live.flush();}
  const errors=panel.snapshot().entries.live.filter(e=>e.type==='error').map(e=>e.text);
  assert.match(errors[0],/INVALID_MAIN_JSON/);
  assert.match(errors[1],/INVALID_MAIN_SCHEMA/);
  const main=panel.snapshot().usage.session.rows.find(r=>r.role==='main');
  assert.equal(main.failed,4);
  assert.equal(main.retries,2);
  assert.equal(main.calls,5);
  assert.doesNotMatch(JSON.stringify(errors),/partial|not-json/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).data),/partial|not-json/);
  assert.equal(sent.length,1);
});

test('only the model selects image inspection, same wording can skip, clarify or select a subset',async t=>{
  const choices={
    1:null,2:'clarify',3:{source:1,images:[4,2],intent:'text'},
    4:{source:1,images:[1,8]},5:{source:2,images:'all'},
    6:{source:1,images:[1,1]},7:inspectSet,8:{source:1,images:[1],url:'https://example.org'},
  };
  const {panel,push,mode,requests}=await instance(t,{images:albumImages,choices,respond:albumResponse});
  await mode(true,true);
  for(let i=1;i<=9;i++){
    push(i,i===7?'帮忙看看':'这是什么角色',album([1,2,3,4,5]));
    await panel.live.flush();
  }
  const detail=requests.filter(r=>r.role==='detail');
  assert.deepEqual(detail.map(r=>r.image.length),[2,5]);
  const main=requests.filter(r=>r.role==='main');
  assert.deepEqual(main.map(r=>r.data.imageDetail?.status),
    [undefined,'ambiguous','album','unavailable','unavailable','unavailable','album','unavailable',undefined]);
  assert.deepEqual(main[2].data.imageDetail.items.map(x=>x.index),[2,4]);
  assert.ok(main.every(r=>!r.data.imageOptions));
  assert.equal(panel.snapshot().images.detailCalls,2);
});

test('a model may choose a specific recent source, without guessing through a broken reference',async t=>{
  const {panel,push,mode,requests}=await instance(t,{images:albumImages,choices:{
    3:{source:2,images:[1]},4:inspectSet
  }});
  await mode(true,true);
  push(1,'首条',album([1]));
  await panel.live.flush();
  push(2,'另一条',album([2]));
  await panel.live.flush();
  push(3,'之前那个');
  await panel.live.flush();
  const opts=requests.filter(r=>r.role==='interest').at(-1).data.imageOptions;
  assert.deepEqual(opts.map(o=>[o.from,o.messageId]),[['recent','2'],['recent','1']]);
  assert.equal(requests.filter(r=>r.role==='detail')[0].image,requests.filter(r=>r.role==='vision')[0].image);
  push(4,'之前那个',scene('ref_msg_idx=unmatched'));
  await panel.live.flush();
  assert.equal(requests.at(-1).data.imageDetail.status,'missing');
  assert.equal(requests.filter(r=>r.role==='detail').length,1);
});

test('web search is model-directed, independent of local RAG and forbidden for read-only or skipped turns',async t=>{
  const {WebLookup}=await import('../../bin/harness/web.js');
  const queries=[];
  const web=new WebLookup({async search(q){
    queries.push(q);
    return [{title:'Example',url:'https://example.org/release',summary:'search-only-evidence'}];
  }});
  const {panel,push,mode,requests,sent}=await instance(t,{web,respond:(req,data)=>{
    if(req.role==='interest')return {text:JSON.stringify({reply:data.triggerIds[0]!=='2',needRag:false,
      webQuery:data.triggerIds[0]==='4'?null:'A public fact'})};
  }});
  await mode(true,false);
  push(1,'查一下');
  await panel.live.flush();
  await mode(true,true);
  for (const i of [2,3,4]){
    push(i,i===3?'现在呢':'查一下');
    await panel.live.flush();
  }
  assert.deepEqual(queries,['A public fact']);
  assert.deepEqual(sent.map(r=>[r.replyToId,r.sequence]),[['3',1],['3',2],['4',undefined]]);
  const mains=requests.filter(x=>x.role==='main');
  assert.equal(mains[0].data.web.sources[0].summary,'search-only-evidence');
  assert.equal(mains[1].data.web,undefined);
  assert.doesNotMatch(JSON.stringify(mains[1]),/search-only-evidence/);
  assert.equal(panel.snapshot().webSearch.found,1);
  const report=panel.snapshot().entries.live.find(e=>e.search).search;
  assert.equal(report.links[0].url,'https://example.org/release');
  assert.equal(report.links[0].summary,undefined);
});

test('a failed evidence check retries the frozen profile slice and publishes only one revision',async t=>{
  let attempts=0;
  const {panel,push,mode,requests,sent}=await instance(t,{respond:req=>{
    if(req.role==='memory' && ++attempts===1) return {text:result([fact('s1','引文不存在')])};
  }});
  await mode(true,false);
  push(1,'我喜欢手冲咖啡');
  await panel.live.flush();
  const target={group:hash(group),key};
  await panel.action('profile-refresh',target);
  await tick();await panel.live.flush();
  const calls=requests.filter(r=>r.role==='memory');
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0].data.utterances,calls[1].data.utterances);
  assert.doesNotMatch(JSON.stringify(calls[1].data),/引文不存在/);
  assert.equal(panel.snapshot().usage.session.memory.calls,2);
  const row=panel.snapshot().usage.session.rows.find(r=>r.role==='memory');
  assert.deepEqual([row.calls,row.failed,row.retries],[2,1,1]);
  const info=panel.profileDetail(target);
  assert.equal(info.revision,1);
  assert.equal(info.pending,0);
  assert.equal(sent.length,0);
});

test('failed profile output retries preserve unverified messages without consulting group limits',async t=>{
  const {panel,push,mode,requests}=await instance(t,{settings:{mentionDailyRequests:0},respond:req=>{
    if(req.role==='memory')return {text:'not JSON'};
  }});
  await mode(true,false);
  push(1,'我喜欢手冲咖啡');
  await panel.live.flush();
  const target={group:hash(group),key};
  await panel.action('profile-refresh',target);
  await tick();await panel.live.flush();
  assert.equal(requests.filter(r=>r.role==='memory').length,1+config.outputRetries);
  assert.equal(panel.snapshot().profileRefresh.warning,'');
  assert.ok(panel.profileDetail(target).error);
  assert.equal(panel.profileDetail(target).pending,1);
  assert.equal(panel.profileDetail(target).revision,0);
});

test('QQ commands are local, deduplicated, excluded from profiles and never sent in read-only mode',async t=>{
  const {panel,mode,push,requests,sent,cache}=await instance(t,{images});
  await mode(true,false);
  push(1,'/status');
  push(2,'/draw private-prompt',{attachments:[picture]});
  await panel.live.flush();
  assert.equal(sent.length,0);
  await mode(true,true);
  push(1,'/status');
  push(3,'<@123> /model',{attachments:[picture]});
  push(4,'/draw 更新我的画像 private-prompt',{},'GROUP_MESSAGE_CREATE');
  push(5,'/status');
  await panel.live.flush();
  assert.deepEqual(sent.map(r=>r.replyToId),['3','4','5']);
  assert.match(sent[0].segments[0].text,/deepseek-flash/);
  assert.match(sent[1].segments[0].text,/未配置/);
  assert.ok(panel.snapshot().entries.live.some(x=>x.text.includes('超级门控')));
  assert.doesNotMatch(JSON.stringify(panel.snapshot().entries),/private-prompt/);
  assert.deepEqual(panel.snapshot().dialogues[0].profiles,[]);
  assert.equal(panel.snapshot().gateContexts.length+panel.snapshot().mainContexts.length,0);
  assert.equal(cache.snapshot().recognized,0);
  assert.equal(panel.snapshot().usage.session.calls,0);
  await mode(false,false);
  push(6,'/status');
  await panel.live.flush();
  assert.equal(sent.length,3);
  assert.equal(requests.length,0);
});

test('manual draw token binds once, follows the OpenID from DM to groups, never authorizes a namesake and survives restart',async t=>{
  const draws=[];
  const provider={async generate(r){
    draws.push(r);return Buffer.from('89504e470d0a1a0a00000000','hex');
  }};
  const {panel,push,mode,requests,sent,base}=await instance(t,{
    draw:{codex:provider,endpoints:new Map([['alpha',provider],['model-2',provider]])},
  });
  const token='test-authorize-a91-offline-fixture-12345';
  const auth='/draw auth '+token;
  const other={author:{member_openid:'other',username:'same label'}};
  const me={author:{member_openid:uid,username:'same label'}};
  const priv={author:{user_openid:uid}};
  const dm=(id,text)=>push(id,text,priv,'C2C_MESSAGE_CREATE');
  await panel.action('draw-token-add',{token});
  await assert.rejects(panel.action('draw-token-add',{token}));
  assert.equal(panel.snapshot().drawTokens.rows.length,1);
  await mode(true,false);
  push(1,auth,other);
  await panel.live.flush();
  assert.equal(panel.snapshot().drawTokens.rows[0].bound,null);
  assert.equal(sent.length,0);
  await mode(true,true);
  push(2,'/draw ordinary sketch',other);
  push(3,'/draw #alpha unavailable',other);
  push(4,'/draw auth invalid');
  push(5,'/draw auth');
  push(6,'/draw auth x y');
  dm(10,'discover');
  await mode(true,true,uid,'friend');
  dm(11,auth);
  dm(12,auth);
  push(13,auth,other);
  push(14,'/draw #alpha oil paint\nmore details',me);
  push(15,'/draw #beta test',other);
  push(16,'discover',me,undefined,'B');
  await mode(true,true,'B');
  push(17,'<@123> /draw #model-2 森林',me,undefined,'B');
  await panel.live.flush();
  assert.deepEqual(sent.filter(r=>r.sequence!==2).map(r=>r.replyToId),['2','3','11','14','15','17']);
  assert.deepEqual(sent.filter(r=>r.sequence===2).map(r=>r.replyToId).sort(),['14','17','2']);
  const forId=id=>sent.find(r=>r.replyToId===id).segments[0].text;
  assert.equal(forId('11'),'注册成功');
  assert.match(forId('3'),/需要先注册/);
  assert.match(forId('15'),/需要先注册/);
  assert.deepEqual(draws.map(d=>[d.model,d.prompt]),[[undefined,'ordinary sketch'],['alpha','oil paint\nmore details'],['model-2','森林']]);
  const info=panel.snapshot();
  assert.ok(info.drawTokens.rows[0].bound);
  const {drawOwner}=await import('../../bin/harness/drawings.js');
  const {idFor}=await import('../../bin/admin/members.js');
  const binding=info.drawTokens.rows[0];
  assert.equal(binding.userId,idFor(drawOwner({groupId:group,userId:uid})));
  assert.equal(binding.userId,idFor(drawOwner({groupId:'qq:123:friend:'+uid,userId:uid})));
  for(const field of ['scope','member','owner']) assert.ok(!(field in binding));
  assert.ok(info.dialogues.every(d=>d.profiles.length===0));
  assert.deepEqual(requests.map(r=>r.role),['main','main']);
  assert.ok(!JSON.stringify([info,draws,sent,requests]).includes(token));
  await panel.disconnect();
  assert.ok(!readFileSync(join(base,'memory','draw-tokens.sqlite')).includes(token));
  const {DrawTokens}=await import('../../bin/admin/draw-tokens.js');
  const reopened=new DrawTokens(join(base,'memory'));
  try{
    const access=(userId,groupId)=>reopened.forUser({groupId,userId},()=>{});
    assert.equal(access(uid,group).registered(),true);
    assert.equal(reopened.snapshot().rows[0].userId,binding.userId);
    assert.equal(access(uid,'qq:999:group:G').registered(),false);
    assert.equal(access(uid,'ob11:123:group:G').registered(),false);
    assert.equal(access('other',group).register(token),false);
    assert.equal(reopened.revoke(info.drawTokens.rows[0].id),true);
    assert.equal(access(uid,group).registered(),false);
    assert.equal(access('other',group).register(token),false);
    assert.equal(reopened.add(token),false);
  }finally{reopened.close();}
});

test('a draw auth request and its quotations do not leak into command output, chat context or frozen profile text',async t=>{
  const {panel,push,mode,requests,sent}=await instance(t);
  await mode(true,true);
  const secret='draw-private-test-991';
  push(1,'/draw auth '+secret);
  await panel.live.flush();
  assert.equal(sent.length,0);
  assert.equal(requests.length,0);
  push(2,'quoted command',{message_type:103,msg_elements:[{content:'/draw auth '+secret}]});
  push(3,'演示中 /draw auth '+secret);
  await panel.live.flush();
  const batch=panel.profiles.store(group).prepare(key,Date.now());
  assert.ok(!JSON.stringify([requests,sent,panel.snapshot(),batch]).includes(secret));
});

test('QQ console tracks real page progress while foreground messages in the same group keep flowing',
  {timeout:5000},async t=>{
  const {WebAgent}=await import('../../bin/harness/web.js');
  const page=Promise.withResolvers(),summarizing=Promise.withResolvers(),finish=Promise.withResolvers();
  const url='https://example.org/article';
  const webAgent=new WebAgent(()=>({
    search:async()=>[{url}],
    fetch:()=>page.promise,
    summarize:async()=>{summarizing.resolve();return finish.promise;},
  }));
  const {panel,push,mode,sent}=await instance(t,{webAgent,respond:(req,data)=>{
    if(req.role==='main' && data.triggerIds.includes('query') && !data.web)
      return modelReply({text:'我去查一下版本。',webFetch:{prompt:'version goal'}});
  }});
  await mode(true,true);
  push('query','查询版本');
  await panel.live.scheduler.idle();
  await tick();
  const reading=panel.snapshot();
  assert.equal(reading.background[0].stage,'读取网页');
  assert.equal(reading.background[0].web.pages,0);
  assert.doesNotMatch(JSON.stringify(reading.background),/version goal|member-A|example.org|qq:123/);
  assert.equal(reading.webSearch.found,0);
  assert.equal(sent[0].segments[0].text,'我去查一下版本。');
  push('later','另一个话题');
  await panel.live.scheduler.idle();
  assert.equal(sent.at(-1).replyToId,'later');
  page.resolve({url,title:'doc',content:'fact one'});
  await summarizing.promise;
  const summary=panel.snapshot();
  assert.ok(summary.version>reading.version);
  assert.equal(summary.background[0].stage,'总结网页');
  assert.equal(summary.background[0].web.pages,1);
  finish.resolve('fact one [1]');
  await panel.live.flush();
  const state=panel.snapshot();
  assert.equal(state.background.length,0);
  assert.equal(state.webSearch.found,1);
  assert.deepEqual(sent.map(r=>[r.replyToId,r.sequence]),[['query',1],['later',undefined],['query',2]]);
  assert.equal(state.entries.live.find(e=>e.search).search.links[0].url,url);
});

test('reply feedback triggers a refresh without a self-description keyword and Main reads its confirmed preference',async t=>{
  const phrase='以后回答先给结论';
  const {panel,push,mode,requests}=await instance(t,{respond:(r,data)=>{
    if(r.role==='interest' && data.triggerIds?.[0]==='1')
      return {text:JSON.stringify({reply:false,needRag:false,profileHints:[0]})};
    if(r.role==='memory')return {text:JSON.stringify({
      schemaVersion:1,facts:[],summary:[],retired:[],replyPreferences:[
        {topic:'结构',text:'先给结论',basis:'explicit',evidence:[{source:'s1',excerpt:phrase}]}],
    })};
  }});
  await mode(true,false);
  push(1,phrase);
  await panel.live.flush();
  await tick();await panel.live.flush();
  assert.equal(panel.snapshot().dialogues[0].profiles[0].revision,1);
  await mode(true,true);
  push(2,'周末怎么安排');
  await panel.live.flush();
  const call=requests.find(r=>r.role==='main');
  assert.deepEqual(JSON.parse(call.data.profile).replyPreferences.explicit,['结构 · 先给结论']);
  const target={group:hash(group),key};
  const {revision,facts}=panel.profileDetail(target);
  const edit={...target,revision,ref:facts[0].ref};
  await assert.rejects(panel.action('profile-edit',{...edit,text:'多'.repeat(49)}),{name:'ZodError'});
  await panel.action('profile-edit',{...edit,text:'好'.repeat(48)});
  assert.ok(requests.filter(r=>r.role==='interest').every(r=>!r.data.profile));
});

test('a live QQ session follows detail eligibility across Pi recovery and text-only reassignment',async t=>{
  const base={provider:'deepseek',model:'deepseek-flash',images:true,ready:true,search:false,reasoning:'none'};
  const selection=detail=>({...base,agents:{detail:{...base,...detail}}});
  const {panel,models,provider,push,mode,requests}=await instance(t,{
    images,selection:selection({ready:false}),choices:{after:inspectSet,disabled:inspectSet},
  });
  await mode(true,true);
  const host=panel.live;
  const ask=async id=>{
    push(id,'这是谁？',{attachments:[picture]});
    await host.flush();
    return requests.find(r=>r.role==='interest' && r.data.triggerIds.includes(id)).data.imageOptions;
  };
  assert.equal(await ask('before'),undefined);
  models.refreshPi(selection({}),{deepseek:provider});
  panel.bridgeStatus(true);
  assert.ok((await ask('after')).length);
  assert.equal(requests.filter(r=>r.role==='detail').length,1);
  models.refreshPi(selection({images:false}),{deepseek:provider});
  panel.bridgeStatus(true);
  assert.equal(await ask('disabled'),undefined);
  assert.equal(requests.filter(r=>r.role==='detail').length,1);
  assert.equal(panel.live,host);
});

test('queued profile work rechecks readiness and survives a lost Pi without a member cooldown',async t=>{
  const {panel,mode,push,provider,models}=await instance(t);
  await mode(true,false);
  push(1,'我喜欢手冲咖啡');
  await panel.live.flush();
  const block=Promise.withResolvers();
  const queue=panel.live.background;
  queue.schedule('direct',group,[],async()=>{await block.promise;return 'observed';});
  const target={group:hash(group),key};
  const refresh=t.mock.method(models,'refreshProfile',async()=>{throw new BridgeError('BRIDGE_EXIT','offline');});
  await panel.action('profile-refresh',target);
  await tick();
  assert.equal(queue.pendingCount,1);
  provider.ready=false;
  block.resolve();
  await queue.idle();
  assert.equal(refresh.mock.callCount(),0);
  provider.ready=true;
  panel.profiles.tick();
  await queue.idle();
  assert.equal(refresh.mock.callCount(),1);
  assert.equal(panel.profileDetail(target).error,undefined);
  assert.deepEqual(panel.profileDetail(target).requested,['manual']);
  refresh.mock.restore();
  panel.profiles.tick();
  await queue.idle();
  assert.equal(panel.profileDetail(target).revision,1);
});

test('ordinary requests to remember something stay in managed group history',async t=>{
  const {panel,push,mode}=await instance(t);
  await mode(true,false);
  const texts=['帮我记一下明天九点开会','记住这个链接','忘掉这事吧'];
  texts.forEach((text,i)=>push(i,text));
  push(4,'更新我的画像');
  await panel.live.flush();
  assert.deepEqual(panel.groupMessages({group:hash(group)}).items.map(r=>r.text),texts.reverse());
});

test('removed local settings return an actionable input error for both edit panels',async t=>{
  const {panel,base}=await instance(t,{editable:true});
  rmSync(join(base,'harness.json'));
  const previous=panel.snapshot().interest.values;
  await assert.rejects(panel.action('interest-settings',{previous,next:previous}),/本机配置文件/);
  await assert.rejects(panel.action('profile-limit',{previous:8,next:9}),/本机配置文件/);
});

test('historical profile hints flag a self-described bot for review without auto-exclusion or publishing evidence',t=>{
  const base=profileDir();
  let store=new GroupProfiles(base,group,6,7);
  t.after(()=>store.close());
  const evidence='我是自动回复机器人';
  store.append(input('bot',evidence),undefined,now);
  assert.equal(store.available(uid),false);
  const w=store.prepare(key,now+six);
  const statement={kind:'address',topic:'身份',text:'自称是自动回复机器人',evidence:[{source:'s1',excerpt:evidence}]};
  assert.equal(store.commit(w,result([statement]),now+six),'published');
  store.close();
  store=new GroupProfiles(base,group,6,7);
  assert.equal(store.list()[0].botCandidate,true);
  assert.equal(store.available(uid),true);
  assert.doesNotMatch(JSON.stringify(store.list()),/自动回复机器人|repeatExcluded/);
  store.withdraw('bot');
  assert.ok(!store.list()[0]?.botCandidate);
  assert.equal(store.available(uid),false);
});

test('a regular member can re-read another member by real QQ mention or unique card, with private feedback only',async t=>{
  const target='member-B-synthetic-openid';
  const order=[],feedback=[],declarations=[];
  let choice='mentioned';
  const {panel,push,mode,sent,requests}=await instance(t,{
    receipt:reply=>{order.push('send'+reply.sequence);},
    respond(req,data){
      if(req.role==='interest' && data.triggerIds?.includes('source'))
        return modelReply({reply:false,reason:'普通闲聊',interestScore:0});
      if(req.role==='memory'){
        order.push('memory');
        return {text:result([{kind:'interest',topic:'咖啡',text:'偏好浅烘',evidence:[{source:'s1',excerpt:'浅烘'}]}])};
      }
      if(req.role==='main'){
        if(data.toolFeedback){
          feedback.push({tools:req.tools,profile:data.profile,...data.toolFeedback});
          return modelReply({text:'画像内容是偏好浅烘'});
        }
        declarations.push({names:req.tools?.map(t=>t.name),target:data.profileTarget});
        return {text:'',toolCall:{name:'profile_read',arguments:{target:choice}}};
      }
    },
  });
  await mode(true,true);
  const author={member_openid:target,member_nickname:'小林',member_role:'member'};
  push('source','最近我最喜欢喝浅烘的咖啡啦',{author},'GROUP_MESSAGE_CREATE');
  await panel.live.flush();
  push('asked','重新读取 <@member-B-synthetic-openid> 的画像',{mentions:[{member_openid:target,is_you:false}]});
  await panel.live.flush();
  assert.deepEqual(order,['send1','memory','send2']);
  assert.deepEqual(requests.filter(r=>r.role==='memory').map(r=>r.data.utterances),
    [[{source:'s1',text:'最近我最喜欢喝浅烘的咖啡啦'}]]);
  assert.equal(panel.profiles.detail(group,memberKey(group,target)).pending,0);
  assert.equal(panel.profiles.detail(group,key),undefined);
  choice='小林';
  push('again','帮我查看小林的画像');
  await panel.live.flush();
  assert.deepEqual(order,['send1','memory','send2','send1','send2']);
  assert.deepEqual(declarations.map(d=>d.target),['mentioned',undefined]);
  assert.ok(declarations.every(d=>d.names.includes('profile_read')));
  assert.deepEqual(feedback,['updated','current'].map(status=>({
    tools:undefined,profile:undefined,name:'profile_read',
    data:{status,subject:'member',guidance:{traits:['偏好浅烘']}},
  })));
  assert.doesNotMatch(JSON.stringify(requests),/member-B/);
  assert.doesNotMatch(JSON.stringify(sent.map(s=>s.segments)),/偏好浅烘|咖啡|guidance|s1|member-B/);
  assert.deepEqual(sent.map(s=>s.sequence),[1,2,1,2]);
});

test('a transient profile transport failure defers pending work by the provider hint instead of six hours',async t=>{
  const {panel,mode,push,models}=await instance(t);
  await mode(true,false);
  push(1,'我喜欢手冲咖啡');
  await panel.live.flush();
  const target={group:hash(group),key};
  const outage=t.mock.method(models,'refreshProfile',async()=>{
    throw new BridgeError('PROVIDER_ERROR','offline',undefined,
      {kind:'overload',status:503,retryAfterMs:90000,retryable:true});
  });
  const start=Date.now();
  await panel.action('profile-refresh',target);
  await tick();
  await panel.live.background.idle();
  assert.equal(outage.mock.callCount(),1);
  const pending=panel.profileDetail(target);
  assert.equal(pending.pending,1);
  assert.equal(pending.error,'PROVIDER_ERROR');
  assert.ok(pending.due>=start+90000 && pending.due<=Date.now()+90000);
  assert.deepEqual(pending.requested,['manual']);
  outage.mock.restore();
  t.mock.timers.enable({apis:['Date'],now:pending.due+1});
  panel.profiles.tick();
  await panel.live.background.idle();
  assert.equal(panel.profileDetail(target).revision,1);
});
