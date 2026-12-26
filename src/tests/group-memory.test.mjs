import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../bin/harness/config.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { GroupArchive } from '../../bin/harness/group-archive.js';
import { ImageCache } from '../../bin/admin/images.js';
import { hash } from '../../bin/admin/profile-store.js';

const groupId='qq:123:group:test';
const msg=(id,text,extra={})=>({groupId,userId:'private-alice',id:String(id),text,timestamp:Date.now(),attachments:[],...extra});
const member={userId:'private-bob'};
const note='本群常聊观星和星图';
const proposal={category:'共同话题',text:note,sources:[0,1]};
const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
function setup(t,{respond,ports={},allow=()=>true,days=0}={}) {
  const dir=mkdtempSync(join(tmpdir(),'pot-room-'));
  const calls=[], sent=[];
  const archive=new GroupArchive(dir,allow,()=>assert.fail('archive unavailable'),days);
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(request){
    const {role,content}=request;
    const data=JSON.parse(content);
    calls.push({...request,data});
    const result=await respond?.(role,data) ?? (role==='interest'?{reply:true,interestScore:10,needRag:false}:
      role==='memory'?{items:[proposal]}:{text:'测试回复'});
    return {text:JSON.stringify(result)};
  }}});
  const host=new Harness(config,{models,archive,output:{async send(reply){sent.push(reply);}},...ports});
  const push=(m,refs)=>{assert.equal(archive.receive(m,refs),true);host.receive(m);};
  t.after(async()=>{await host.stop();archive.close();rmSync(dir,{recursive:true,force:true});});
  return {host,calls,archive,push,sent,dir,file:join(dir,'groups',hash(groupId),'group.md')};
}

test('room Markdown survives restart and manual edits during synthesis, only supported shared notes reach gate and main',async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  const {host,archive,file,push,calls}=setup(t,{respond:async role=>{
    if (role==='memory') {entered.resolve(); await release.promise;}
  }});
  push(msg(1,'星图适合用来找星座',{timestamp:Date.now()-2*3600000}));
  await host.flush();
  assert.ok(existsSync(file));
  assert.equal(calls.filter(c=>c.role==='memory').length,0);
  push(msg(2,'手机上的星图看起来也很方便',member));
  const finish=host.flush();
  await entered.promise;
  assert.ok(calls.some(c=>c.role==='interest'));
  writeFileSync(file,readFileSync(file,'utf8').replace('## 人工编辑','## 人工编辑\n\n本群又叫天文小组'));
  release.resolve();
  await finish;
  const md=readFileSync(file,'utf8');
  assert.match(md,/天文小组/);
  assert.ok(md.includes(note));
  const memory=calls.find(c=>c.role==='memory');
  assert.doesNotMatch(memory.content,/private-|天文小组|qq:|[a-f0-9]{64}/);
  assert.equal(new Set(memory.data.messages.map(m=>m.speaker)).size,2);
  archive.close();
  calls.length=0;
  push(msg(3,'介绍一下我们群', {mentionedBot:true}));
  await host.flush();
  assert.deepEqual(calls.map(c=>c.role),['interest','main']);
  for(const {data} of calls) {
    assert.match(data.groupProfile,/天文小组/);
    assert.ok(data.groupProfile.includes(note));
  }
  assert.equal(archive.groupProfile('qq:123:group:other'),undefined);
  assert.equal(archive.groupProfile('qq:123:friend:test'),undefined);
  archive.withdraw(groupId,'1');
  assert.ok(!readFileSync(file,'utf8').includes(note));
  assert.match(archive.groupProfile(groupId),/天文小组/);
});

test('single-speaker claims, invalid indexes, private messages, removed evidence and deauthorized work are excluded',async t=>{
  let allowed=true;
  const {archive,file,dir}=setup(t,{allow:()=>allowed});
  archive.receive(msg(1,'讨论星图'));
  archive.receive(msg(2,'今天也在聊星图'));
  archive.receive(msg(3,'这个链接 https://example.org',member));
  archive.receive(msg(4,'私聊',{...member,groupId:'qq:123:friend:alice'}));
  assert.equal(archive.prepareGroup(groupId),undefined);
  archive.receive(msg(5,'观星前先看看星图',member));
  const work=archive.prepareGroup(groupId);
  assert.equal(work.samples.length,3);
  allowed=false;
  archive.commitGroup(groupId,work,[{...proposal,sources:[0,2]}]);
  assert.equal(existsSync(file),false);
  allowed=true;
  archive.withdraw(groupId,'5');
  archive.commitGroup(groupId,work,[proposal,{...proposal,sources:[0,3]},{...proposal,sources:[1,2]}]);
  assert.equal(archive.groupProfile(groupId),undefined);
  assert.doesNotMatch(readFileSync(file,'utf8'),/本群常聊/);
  assert.equal(existsSync(join(dir,'groups',hash('qq:123:friend:alice'))),false);
});

test('QQ quote index miss and OneBot direct reply both resolve from SQLite after restart without forwarding IDs',async t=>{
  const {archive,host,calls,push}=setup(t);
  for (const [i,group] of [groupId,'ob11:123:group:other'].entries()) {
    const ref=hash('opaque-index');
    archive.receive(msg('old','相约观星'+i,{groupId:group}),{current:ref});
    archive.close();
    calls.length=0;
    push(msg('ask','约了什么',{groupId:group,mentionedBot:true,
      ...(i?{replyToId:'old'}:{unresolvedQuote:true})}),i?undefined:{parent:ref});
    await host.flush();
    assert.deepEqual(calls.map(c=>c.role),['interest','main']);
    for(const {data} of calls) {
      assert.equal(data.archivedQuotes[0].text,'相约观星'+i);
      assert.equal(data.archivedQuotes[0].triggerId,'ask');
      assert.equal(data.archivedQuotes[0].sameSender,true);
      assert.doesNotMatch(JSON.stringify(data.archivedQuotes),/private-|[a-f0-9]{64}/);
      assert.equal(data.messages.some(m=>m.text==='相约观星'+i),false);
    }
    archive.withdraw(group,'old');
    assert.equal(archive.quote(msg('ask','?',{groupId:group,replyToId:'old'})),undefined);
  }
});

test('ambiguous, expired, missing and cross-group links cannot select another message',t=>{
  const {archive}=setup(t,{days:1});
  const current=hash('collision');
  archive.receive(msg('a','A'),{current});
  archive.receive(msg('b','B'),{current});
  const ask=msg('c','?',{unresolvedQuote:true});
  archive.receive(ask,{parent:current});
  assert.equal(archive.quote(ask),undefined);
  const elsewhere=msg('d','?',{groupId:'qq:123:group:elsewhere',replyToId:'a'});
  archive.receive(elsewhere);
  assert.equal(archive.quote(elsewhere),undefined);
  const direct=msg('e','?',{replyToId:'a'});
  archive.receive(direct);
  assert.equal(archive.quote(direct).text,'A');
  t.mock.timers.enable({apis:['Date'], now:Date.now()+86400001});
  assert.equal(archive.quote(direct),undefined);
});

test('archived quoted albums keep image positions, verify cached originals and never expose file digests',async t=>{
  let cache, captured;
  const {archive,host,calls,push,dir}=setup(t,{
    respond:role=>role==='interest'?{reply:true,needRag:false,imageQuery:{source:1,images:[2]}}:undefined,
    ports:{archivedImages:(source,files)=>cache.archivedImages(source,files),
      async inspect(_,plan,signal){
        captured=await cache.original(plan.message,plan.selected[0].asset.id,undefined,signal);
        return {status:'observed',basis:'星空'};
      }},
  });
  cache=new ImageCache(join(dir,'cache'),config.imageCache,{visionCacheVersion:'fixture'});
  t.after(()=>cache.close());
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAwMCAO+/a/8AAAAASUVORK5CYII=','base64');
  const digest=await cache.rememberDrawing(bytes);
  const old=msg('old','图集',{attachments:[{kind:'image',id:'a'},{kind:'image',id:'b'}]});
  archive.receive(old);
  archive.image(old,'b',digest);
  archive.close();
  push(msg('ask','第二张是什么',{replyToId:'old',mentionedBot:true}));
  await host.flush();
  assert.equal(calls[0].data.imageOptions[0].count,2);
  assert.deepEqual(captured,bytes);
  assert.ok(calls.every(c=>!c.content.includes(digest)));
});

test('claims require two distinct speakers and existing source slots, clearing removes only the derived section',async t=>{
  const {archive,file}=setup(t);
  archive.receive(msg(1,'喜欢研究星图'));
  archive.receive(msg(2,'星图的绘制很复杂'));
  archive.receive(msg(3,'星图用来辨认星座',member));
  archive.groupProfile(groupId);
  writeFileSync(file,readFileSync(file,'utf8').replace('## 人工编辑','## 人工编辑\n人工保留'));
  archive.commitGroup(groupId,archive.prepareGroup(groupId),[
    {...proposal,text:'单人观点'}, {...proposal,text:'虚假来源',sources:[0,9]}, {...proposal,sources:[0,2]},
  ]);
  assert.match(readFileSync(file,'utf8'),/本群常聊/);
  assert.doesNotMatch(readFileSync(file,'utf8'),/单人观点|虚假来源/);
  await archive.clear(groupId);
  assert.match(readFileSync(file,'utf8'),/人工保留/);
  assert.doesNotMatch(readFileSync(file,'utf8'),/本群常聊/);
});

test('read-only groups do not generate or inject a shared profile',async t=>{
  const {host,calls,push,file}=setup(t,{ports:{gateOnly:()=> 'observe'}});
  push(msg(1,'喜欢研究星图'));
  push(msg(2,'准备去观星',member));
  await host.flush();
  assert.deepEqual(calls.map(c=>c.role),['interest']);
  assert.equal(calls[0].data.groupProfile,undefined);
  assert.equal(existsSync(file),false);
});

test('a backlog of eligible group evidence drains in order and keeps each inference bounded',async t=>{
  const {archive,host,calls}=setup(t,{respond:role=>role==='memory'?{items:[]}:undefined});
  const expected=Array.from({length:100},(_,i)=>'观星地图样本'+i);
  expected.forEach((text,i)=>archive.receive(msg(i+1,text,{timestamp:Date.now()-3*3600000,...(i%2 ? member : {})})));
  host.receive(msg(100,expected[99],member));
  await host.flush();
  const batches=calls.filter(c=>c.role==='memory').map(c=>c.data.messages);
  assert.deepEqual(batches.map(items=>items.length),[32,32,32,4]);
  assert.deepEqual(batches.flat().map(row=>row.text),expected);
  archive.close();
  assert.equal(archive.prepareGroup(groupId),undefined);
});

test('a scan passes filtered and single-speaker pages and revalidates pending evidence after reopen',async t=>{
  const {archive,host,calls}=setup(t);
  for(let i=1;i<=80;i++) archive.receive(msg(i,'https://example.org/private'));
  for(let i=81;i<=160;i++) archive.receive(msg(i,'来自甲的星图'+i));
  host.receive(msg(160,'来自甲的星图160'));
  await host.flush();
  assert.equal(calls.filter(c=>c.role==='memory').length,0);
  archive.close();
  archive.withdraw(groupId,'160');
  for(let i=161;i<=235;i++) archive.receive(msg(i,'https://example.org/more'));
  const next=msg(236,'来自乙的观星建议',member);
  archive.receive(next);
  host.receive(next);
  await host.flush();
  const memory=calls.filter(c=>c.role==='memory');
  assert.equal(memory.length,1);
  const rows=memory[0].data.messages;
  assert.ok(rows.length<=32 && rows.some(row=>row.text==='来自甲的星图159'));
  assert.equal(rows.at(-1).text,next.text);
  assert.doesNotMatch(memory[0].content,/160|https:|private-alice/);
});

test('a failed group inference keeps its original evidence available to the next run',async t=>{
  const {archive,host}=setup(t,{respond:role=>{if (role==='memory') throw new Error('offline');}});
  for(let i=1;i<=66;i++) archive.receive(msg(i,'测试星图'+i,i%2 ? member : {}));
  host.receive(msg(66,'测试星图66'));
  await host.flush();
  archive.close();
  const retry=archive.prepareGroup(groupId);
  assert.equal(retry.samples[0].seq,1);
  assert.equal(retry.samples.at(-1).seq,32);
});

test('old plaintext credentials cannot return through a quote, an archive tool or group synthesis',async t=>{
  const {openDatabase}=await import('../../bin/harness/sqlite.js');
  const {archive,dir}=setup(t);
  const secret='Bearer '+'Z'.repeat(28);
  const request=msg('lookup','之前聊到什么',{replyToId:'old'});
  archive.receive(msg('old','星图指南'));
  archive.receive(msg('next','我也在研究星图',member));
  archive.receive(request);
  archive.close();
  const db=openDatabase(join(dir,'groups',hash(groupId),'messages.sqlite'));
  try {db.prepare('UPDATE messages SET body=? WHERE seq=1').run('星图指南 '+secret);}
  finally {db.close();}
  assert.match(archive.quote(request).text,/凭据已移除/);
  assert.doesNotMatch(JSON.stringify(archive.page(groupId)),/ZZZZ/);
  assert.equal(archive.prepareGroup(groupId),undefined);
  const result=await archive.withHistory(request,request.id,{name:'history_fuzzy',args:{query:'星图',terms:['星图']}},
    new AbortController().signal,async r=>r);
  assert.ok(result.items.some(item=>item.text.includes('凭据已移除')));
  assert.doesNotMatch(JSON.stringify(result),/ZZZZ/);
});

test('room synthesis waits for evidence or two hours and never publishes a withdrawn sample',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const {host,archive,calls,push}=setup(t);
  push(msg(1,'喜欢看流星'));
  push(msg(2,'今天有流星雨',member));
  await host.flush();
  assert.equal(calls.filter(c=>c.role==='memory').length,0);
  t.mock.timers.tick(2*3600000-1);
  await host.flush();
  assert.equal(calls.filter(c=>c.role==='memory').length,0);
  t.mock.timers.tick(1);
  await host.flush();
  assert.equal(calls.filter(c=>c.role==='memory').length,1);
  for(let i=3;i<15;i++)push(msg(i,'观测地点'+i,i%2?member:{}));
  await host.flush();
  assert.deepEqual(calls.filter(c=>c.role==='memory').map(c=>c.data.messages.length),[2,12]);
  push(msg(15,'手绘星图'));
  push(msg(16,'手绘月亮',member));
  await host.flush();
  archive.withdraw(groupId,'16');
  host.withdraw(groupId,'16');
  t.mock.timers.tick(2*3600000);
  await host.flush();
  assert.equal(calls.filter(c=>c.role==='memory').length,2);
});

test('group notes retry a broken envelope and keep only independently valid entries',async()=>{
  const calls=[];
  const models=new ModelRouter({...config,outputRetries:1},'deepseek',{deepseek:{
    async complete(req){
      calls.push(JSON.parse(req.content));
      return {text:calls.length===1?'broken':'```json\n'+JSON.stringify({items:[proposal,{text:'bad'}]})+'\n```'};
    },
  }});
  const notes=await models.refreshGroup('group','{"messages":[]}',AbortSignal.timeout(2000),()=>{});
  assert.deepEqual(notes,[proposal]);
  assert.match(calls[1].outputRetry,/items/);
  assert.equal(calls.length,2);
});
