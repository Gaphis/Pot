import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Controller} from '../../bin/admin/controller.js';
import {MemberDirectory} from '../../bin/admin/members.js';
import {loadConfig} from '../../bin/harness/config.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {recognitionScope} from '../../bin/harness/recognition.js';
import {translate,QQGateway} from '../../bin/plugin/qq/gateway.js';
const root=fileURLToPath(new URL('../../',import.meta.url));
const config=loadConfig(join(root,'config/harness.json'));
const id='member-over-twelve-characters';
const gid='qq:123:group:gate';
const nickname={username:'昵称',member_nickname:'组内名',member_role:'admin',avatar:'https://example.invalid/private'};
function frame(mid,group='gate',author=nickname) {
  return {id:mid,timestamp:'2026-12-20T14:36:56+08:00',content:'today',group_openid:group,
    author:{member_openid:id,...author},mentions:[{member_nickname:'被提到的人',member_openid:'not-the-sender'}]};
}
function workspace(t){
  const dir=mkdtempSync(join(root,'tmp/members-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('identity metadata comes from author only, tolerates blank optional fields and omits avatar URLs',()=>{
  const result=translate('123','GROUP_MESSAGE_CREATE',frame('1'));
  assert.deepEqual(result.sender,{card:'组内名',username:'昵称',role:'admin',avatar:true,targets:['not-the-sender']});
  assert.doesNotMatch(JSON.stringify(result),/example\.invalid|被提到的人/);
  const blank=translate('123','GROUP_MESSAGE_CREATE',frame('2','gate',{username:' ',member_nickname:null,member_role:'unrecognised'}));
  assert.equal(blank.message.userId,id);
  assert.equal(blank.sender.role,undefined);
  assert.equal(blank.sender.username,undefined);
  const dm=translate('123','C2C_MESSAGE_CREATE',frame('3','gate',{...nickname,user_openid:'dm1'}));
  assert.equal(dm.sender.card,undefined);
  assert.equal(dm.sender.role,undefined);
  assert.equal(dm.sender.username,'昵称');
});

test('historical digests match returning speakers, preserve earlier names and stay isolated per conversation',async t=>{
  const file=join(workspace(t),'qq-members.local.json');
  const key=createHash('sha256').update(JSON.stringify([gid,id])).digest('hex');
  writeFileSync(file,JSON.stringify({version:1,members:[{scope:recognitionScope(gid),key,count:7,imported:7,lastSeen:1}]}));
  const directory=new MemberDirectory(file);
  assert.equal(directory.observe(gid,id,2,{username:'小蓝'}).name,'小蓝');
  assert.equal(directory.observe(gid,id,3,{card:'蓝猫'}).name,'蓝猫');
  assert.equal(directory.observe(gid,id,4,{username:'大蓝',card:'猫猫'}).name,'猫猫');
  assert.equal(directory.observe(gid,id,5,{}).name,'猫猫');
  assert.equal(directory.observe(gid,id,3,{card:'过期数据'}).name,'猫猫');
  directory.observe('qq:123:group:other',id,5,{username:'另一个群'});
  await directory.flush();
  const reopened=new MemberDirectory(file);
  const {rows}=reopened.snapshot([gid]);
  assert.equal(rows.length,1);
  assert.equal(rows[0].count,12);
  assert.equal(rows[0].imported,7);
  assert.deepEqual(rows[0].aliases,['蓝猫','小蓝']);
  assert.equal(rows[0].card,'猫猫');
  assert.equal(reopened.snapshot([]).rows.length,0);
  assert.doesNotMatch(readFileSync(file,'utf8'),/member-over-twelve|qq:123|过期数据/);
  if (process.platform!=='win32')assert.equal(statSync(file).mode&0o077,0);
});

test('only allowed senders count, duplicate events do not rename, gate sees just display name and short ID', async t=>{
  const dir=workspace(t);
  const calls=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    calls.push(JSON.parse(req.content));
    return {text:'{"reply":true,"needRag":false}'};
  }}});
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('Test');});
  const panel=new Controller(config,join(dir,'admin.local.json'),models,true,'ws://127.0.0.1:6700');
  t.after(()=>panel.disconnect());
  await panel.action('qq-connect',{appId:'123',appSecret:'test-only'});
  await panel.action('qq-access',{groups:[],gateGroups:['gate'],friends:[]});
  const push=f=>{
    const {peer,message,images,sender}=translate('123','GROUP_AT_MESSAGE_CREATE',f);
    hooks.receive(peer,message,images,sender);
  };
  push(frame('1','stranger'));
  assert.equal(panel.snapshot().members.rows.length,0);
  await panel.action('gate-mode',{enabled:true});
  push(frame('2'));
  push(frame('2','gate',{member_nickname:'invalid'}));
  await panel.live.flush();
  const {members,counts,entries}=panel.snapshot();
  assert.equal(members.rows.length,1);
  assert.equal(members.rows[0].count,1);
  assert.equal(members.rows[0].role,'admin');
  assert.equal(counts.sent,0);
  assert.equal(calls.length,1);
  assert.equal(calls[0].messages[0].userId,members.rows[0].id);
  assert.equal(calls[0].messages[0].senderName,'组内名');
  assert.match(entries.live[0].label,/组内名/);
  assert.doesNotMatch(JSON.stringify(calls),/invalid|昵称|admin|member-over-twelve|example\.invalid/);
  await panel.members.flush();
  assert.doesNotMatch(readFileSync(join(dir,'qq-members.local.json'),'utf8'),/today|private|member-over-twelve/);
  await panel.action('qq-access',{groups:[],gateGroups:[],friends:[]});
  assert.equal(panel.snapshot().members.rows.length,0);
});

test('member snapshots evict least recently seen speakers and flush the latest counts',async t=>{
  const file=join(workspace(t),'qq-members.local.json');
  const directory=new MemberDirectory(file,3);
  for(const [id,time] of [['a',1],['b',2],['c',3],['a',4],['d',5]]) {
    directory.observe(gid,id,time,{card:'name-'+id});
  }
  assert.deepEqual(directory.snapshot([gid]).rows.map(m=>m.card),['name-d','name-a','name-c']);
  await directory.flush();
  const saved=new MemberDirectory(file).snapshot([gid]).rows;
  assert.deepEqual(saved.map(m=>m.count),[1,2,1]);
});

test('unreadable member file is not overwritten',t=>{
  const file=join(workspace(t),'qq-members.local.json');
  writeFileSync(file,'broken');
  const directory=new MemberDirectory(file);
  directory.observe(gid,id,1,{username:'x'});
  assert.ok(directory.snapshot([gid]).warning);
  assert.equal(readFileSync(file,'utf8'),'broken');
});

test('manual repeat exclusion uses the same group-scoped short ID as the member list',t=>{
  const file=join(workspace(t),'member.json');
  const candidate=new MemberDirectory(join(workspace(t),'source.json'));
  const code=candidate.observe(gid,id,Date.now(),{username:'Bot'}).id;
  const directory=new MemberDirectory(file,100,()=>{},{...config.repeat,ignoredMembers:[code]});
  directory.observe(gid,id,Date.now(),{username:'Bot'});
  const other='qq:123:group:else';
  directory.observe(other,id,Date.now(),{username:'Bot'});
  assert.equal(directory.snapshot([gid]).rows[0].repeatExcluded,true);
  assert.equal(directory.snapshot([other]).rows[0].repeatExcluded,undefined);
  return Promise.all([candidate.flush(),directory.flush()]);
});
