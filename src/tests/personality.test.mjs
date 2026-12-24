import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as tick} from 'node:timers/promises';
import {mkdtempSync,copyFileSync,writeFileSync,readFileSync,rmSync,statSync,symlinkSync} from 'node:fs';
import {Controller} from '../../bin/admin/controller.js';
import {loadConfig,readPersonality} from '../../bin/harness/config.js';
import {applyPersonality} from '../../bin/harness/personality.js';
import {parseCommand} from '../../bin/harness/commands.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {QQGateway,translate} from '../../bin/plugin/qq/gateway.js';
import {PersonalityUpdates} from '../../bin/admin/personality.js';
import {memberKey} from '../../bin/admin/members.js';

const policy={name:'小星',quiet:['请安静'],topics:[{name:'旧爱好',keywords:['桌游']},{name:'电影',keywords:['老电影']}]};
const card={persona:'# 小星\n\n喜欢桌游。\n也爱看老电影。',participation:policy};
const request='把桌游改成钢琴。';
const patch={mode:'patch',edits:[{before:'喜欢桌游。',after:'喜欢钢琴。'}],
  participation:{remove:['旧爱好'],upsert:[{name:'音乐',keywords:['钢琴']}]}};
const changed=JSON.stringify(patch);
function local(t){
  const folder=mkdtempSync(join(tmpdir(),'pot-personality-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const configFile=join(folder,'harness.json'),manifest=join(folder,'persona.local.json');
  const access=join(folder,'personality-access.local.json');
  copyFileSync(new URL('../../config/harness.defaults.json',import.meta.url),join(folder,'harness.defaults.json'));
  loadConfig(configFile);
  writeFileSync(manifest,JSON.stringify({ref:'persona.local.md',participation:policy}));
  writeFileSync(join(folder,'persona.local.md'),card.persona+'\n');
  const settings=loadConfig(configFile);
  return {folder,configFile,manifest,settings,access};
}

test('only the outer command is actionable, including multiline text after a real mention',()=>{
  const text='/update personality # New\n\nsecond line';
  assert.deepEqual(parseCommand({text:'<@!42> '+text,mentionedBot:true}),{name:'update',argument:text.slice(8)});
  for(const other of ['讨论 '+text,'/updates personality x','<@!42> '+text])
    assert.equal(parseCommand({text:other,mentionedBot:false}),undefined);
});

test('full card uses the original Markdown, partial edits preserve unrelated text, names and quiet settings',()=>{
  const replacement='# 小蓝\n我爱下雨天。';
  const result=applyPersonality(card,replacement,JSON.stringify({mode:'replace',participation:{name:'小蓝',topics:[]}}));
  assert.deepEqual(result.card,{persona:replacement,participation:{name:'小蓝',topics:[],quiet:policy.quiet}});
  const updated=applyPersonality(card,request,changed).card;
  assert.equal(updated.persona,card.persona.replace('桌游','钢琴'));
  assert.deepEqual(updated.participation,{...policy,topics:[policy.topics[1],patch.participation.upsert[0]]});
  const style=applyPersonality(card,'少用标点',JSON.stringify({mode:'patch',edits:[],append:'少用标点。'}));
  assert.deepEqual(style.card.participation,card.participation);
  assert.equal(style.card.persona,card.persona+'\n\n少用标点。');
  assert.equal(applyPersonality(card,'?',JSON.stringify({mode:'clarify'})),undefined);
  for(const plan of [
    {...patch,ref:'../secret.md'},
    {...patch,participation:{quiet:[]}},
    {...patch,participation:{remove:['不存在']}},
    {...patch,participation:{upsert:[{name:'新话题',keywords:[]}]}},
    {...patch,edits:[{before:'看不到',after:'错误'}]},
    {...patch,edits:[{before:'。',after:'!'}]},
    {...patch,edits:[...patch.edits,{before:'桌游',after:'new'}]},
    {...patch,edits:[{before:card.persona,after:''}]},
    {...patch,append:'z'.repeat(8192)},
    {mode:'replace',participation:{name:'',topics:[]}},
    {mode:'replace',participation:{name:'test',topics:[],quiet:[]}},
  ])assert.throws(()=>applyPersonality(card,request,JSON.stringify(plan)));
});

test('card ref is local, fails closed on invalid objects and never reads a link',t=>{
  const {configFile,manifest,folder}=local(t);
  for(const ref of ['../file.md','/tmp/file.md','x.md/../persona.local.md','persona.local.json','no-file.md']){
    writeFileSync(manifest,JSON.stringify({ref}));
    assert.throws(()=>loadConfig(configFile));
  }
  writeFileSync(manifest,JSON.stringify({ref:'persona.local.md',persona:'inline'}));
  assert.throws(()=>loadConfig(configFile));
  if(process.platform!=='win32'){
    symlinkSync(join(folder,'persona.local.md'),join(folder,'link.md'));
    writeFileSync(manifest,JSON.stringify({ref:'link.md'}));
    assert.throws(()=>loadConfig(configFile));
  }
});

const groupId='qq:123:group:G';
const author='actual-openid';
const msg={groupId,id:'message',userId:author};
test('a committed change switches the entire card, keeps a rollback copy, and cannot replay after restart',async t=>{
  const {configFile,manifest,access,folder}=local(t);
  const runtime={configFile,canRestart:()=>true,restart:()=>{}};
  const model={editPersonality:async(c,r)=>applyPersonality(c,r,changed)};
  const service=new PersonalityUpdates(access,model,runtime);
  assert.equal(service.permit(msg),undefined);
  service.grant(groupId,memberKey(groupId,author));
  assert.equal(service.permit({...msg,userId:'other'}),undefined);
  assert.equal(service.permit({...msg,groupId:'qq:999:group:G'}),undefined);
  assert.equal(service.permit({...msg,groupId:'ob11:123:group:G'}),undefined);
  assert.ok(service.permit({...msg,groupId:'qq:123:friend:actual-openid'}));
  const outcome=await service.permit(msg).apply(request,new AbortController().signal);
  assert.equal(outcome.restart,runtime.restart);
  const current=readPersonality(configFile);
  assert.equal(current.card.persona,card.persona.replace('桌游','钢琴'));
  assert.equal(current.card.participation.topics.at(-1).name,'音乐');
  const previous=JSON.parse(readFileSync(join(folder,'persona.previous.local.json'),'utf8'));
  assert.deepEqual(previous.participation,policy);
  assert.equal(readFileSync(join(folder,previous.ref),'utf8').trimEnd(),card.persona);
  assert.doesNotMatch(readFileSync(manifest,'utf8'),/喜欢钢琴|也爱看老电影/);
  assert.doesNotMatch(readFileSync(access,'utf8'),/actual-openid|喜欢|message/);
  if(process.platform!=='win32')assert.equal(statSync(current.path).mode&0o077,0);
  const again=new PersonalityUpdates(access,model,runtime);
  assert.equal(again.permit(msg),undefined);
  assert.ok(again.permit({...msg,id:'fresh'}));
});

test('revocation, conflicting local edits and unsupported restart never publish a pending update',async t=>{
  for(const path of ['revoke','conflict','unsupported','abort']){
    const {configFile,manifest,access,folder}=local(t);
    const original=readFileSync(manifest,'utf8');
    const stop=new AbortController();
    const runtime={configFile,canRestart:()=>path!=='unsupported',restart:()=>assert.fail()};
    const service=new PersonalityUpdates(access,{async editPersonality(c,r){
      if(path==='revoke')service.revoke(service.snapshot().accounts[0].grant);
      if(path==='conflict')writeFileSync(join(folder,'persona.local.md'),'local change');
      if(path==='abort')stop.abort();
      if(path==='unsupported')assert.fail('must not request model');
      return applyPersonality(c,r,changed);
    }},runtime);
    service.grant(groupId,memberKey(groupId,author));
    const work=service.permit(msg).apply(request,stop.signal);
    if(path==='abort')await assert.rejects(work,{name:'AbortError'});
    else assert.equal((await work).restart,undefined);
    assert.equal(readFileSync(manifest,'utf8'),original);
    assert.equal(loadConfig(configFile).persona,path==='conflict'?'local change':card.persona);
  }
});

test('QQ authorization uses the selected sender, stays silent for other admins and protects private content',async t=>{
  const {settings,configFile,folder}=local(t);
  const events=[],calls=[];
  const start=Promise.withResolvers(),resume=Promise.withResolvers();
  const target={provider:'openai-codex',model:'chat',reasoning:'low',ready:true,images:true,search:true};
  const models=new ModelRouter(settings,'deepseek',{'openai-codex':{async complete(r,model){
    calls.push({role:r.role,data:JSON.parse(r.content),model});
    if(r.role==='personality'){
      events.push('model');
      start.resolve();
      await resume.promise;
      return {text:changed};
    }
    return {text:'{"reply":false,"needRag":false}'};
  }}},undefined,{...target,agents:{personality:{...target,model:'editor'}}});
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('Test');});
  t.mock.method(QQGateway.prototype,'send',async r=>{events.push(r.sequence);});
  const runtime={configFile,canRestart:()=>true,restart:()=>events.push('restart')};
  const panel=new Controller(settings,join(folder,'admin.local.json'),models,true,'ws://127.0.0.1:6700',false,
    undefined,true,undefined,undefined,undefined,undefined,runtime);
  t.after(()=>panel.disconnect());
  await panel.action('qq-connect',{appId:'123',appSecret:'fake'});
  function push(id,content,user=author,extra={}){
    const frame=translate('123','GROUP_MESSAGE_CREATE',{id,timestamp:new Date().toISOString(),content,
      group_openid:'G',author:{member_openid:user,username:'同名',member_role:'owner'},...extra});
    hooks.receive(frame.peer,frame.message,frame.images,frame.sender);
  }
  const mode=reply=>panel.action('qq-mode',{kind:'group',id:'G',appId:'123',read:true,reply});
  push('discover','hello');
  await mode(true);
  push('first','ordinary chat');
  await panel.live.flush();
  const state=panel.snapshot();
  const grant={bot:'qq:123',group:state.dialogues[0].key,id:state.members.rows[0].id};
  const command='/update personality '+request;
  push('denied',command);
  await panel.action('personality-grant',grant);
  push('wrong',command,'someone-else');
  push('quoted',command,author,{message_type:103,msg_elements:[{content:'quote'}]});
  await panel.live.flush();
  await mode(false);
  push('readonly',command);
  await panel.live.flush();
  assert.equal(calls.length,1);
  assert.ok(!events.includes('model'));
  events.length=0;
  await mode(true);
  push('accepted',command);
  push('accepted',command);
  await start.promise;
  assert.deepEqual(events,[1,'model']);
  assert.equal(calls.at(-1).model.model,'editor');
  assert.equal(calls.at(-1).data.request,request);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/ordinary chat|actual-openid|qq:123|请安静/);
  assert.equal(panel.live.messages.get(groupId,'accepted'),undefined);
  assert.doesNotMatch(JSON.stringify(panel.snapshot()),/把桌游改成|喜欢桌游。|喜欢钢琴。/);
  resume.resolve();
  await panel.live.flush();
  await tick();
  assert.deepEqual(events,[1,'model',2,'restart']);
  assert.equal(loadConfig(configFile).persona,card.persona.replace('桌游','钢琴'));
  assert.deepEqual(panel.live.gateHistories.get(groupId).snapshot().rows.length,1);
});
