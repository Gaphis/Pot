import {modelReply} from './tool-fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync,rmSync,writeFileSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { QQGateway,translate } from '../../bin/plugin/qq/gateway.js';
import { qqVoice } from '../../bin/plugin/qq/voice.js';
import { encode as onebot } from '../../bin/plugin/onebot11/codec.js';
import { createPi } from '../../bin/bridge/pi.js';
import { BridgeError, requestSchema } from '../../bin/bridge/protocol.js';
import { PiProvider } from '../../bin/harness/pi-provider.js';
import { localVoice } from '../../bin/admin/local-voice.js';
import { UsageMeter } from '../../bin/harness/usage.js';
import { ModelContexts } from '../../bin/admin/model-contexts.js';
import { messageSchema } from '../../bin/harness/contracts.js';
import { Controller } from '../../bin/admin/controller.js';
import { loadConfig, initLocalConfig } from '../../bin/harness/config.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { Harness } from '../../bin/harness/harness.js';
import { mainTools } from '../../bin/harness/main-tools.js';
import { answerSchema } from '../../bin/harness/agents.js';
import { offlineCodex } from './codex-fixture.mjs';
import { fixture } from './voice-fixture.mjs';

const {decode,getDuration}=createRequire(new URL('../../bin/package.json',import.meta.url))('silk-wasm');
const config={ ...loadConfig(new URL('../../config/harness.json',import.meta.url)), directWindowMs: 0 };
const room='qq:123:group:G';
const signal=()=>AbortSignal.timeout(5000);
function folder(t){
  const root=mkdtempSync(join(tmpdir(),'pot-voice-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function router(respond){
  return new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    const data=JSON.parse(req.content);
    if(req.role==='interest')return {text:'{"reply":true,"reason":"直接请求","interestScore":9,"needRag":false}'};
    if(req.role==='mention')return {text:'{"summary":"","sourceIndexes":[]}'};
    assert.equal(req.role,'main');
    return modelReply(respond(req,data));
  }}});
}

test('QQ converts local mono PCM WAV into validated SILK, trims padding, accepts existing packets and rejects malformed or oversized inputs', async()=>{
  const voice=await qqVoice(fixture(),signal());
  assert.equal(voice[0],2);
  assert.equal(voice.toString('ascii',1,10),'#!SILK_V3');
  assert.ok(getDuration(voice)>=620 && getDuration(voice)<=660);
  assert.ok((await decode(voice,24000)).data.length>0);
  assert.deepEqual(await qqVoice(voice,signal()),voice);
  assert.deepEqual(await qqVoice(Buffer.concat([voice.subarray(1),Buffer.from([255,255])]),signal()),voice);
  const broken=fixture();
  broken.writeUInt32LE(9999999,40);
  const silent=fixture();silent.fill(0,44);
  for(const bytes of [Buffer.alloc(0),Buffer.alloc(7*1024*1024),voice.subarray(0,11),voice.subarray(0,10),broken,silent])
    await assert.rejects(qqVoice(bytes,signal()),{code:'QQ_VOICE_FORMAT'});
  const abort=new AbortController();
  const pending=qqVoice(fixture(),abort.signal);
  abort.abort();
  await assert.rejects(pending,{name:'AbortError'});
});

test('voice transport rejects ambiguous segments, honours cancellation after upload, never retries an uncertain delivery',async t=>{
  let allowed=true,delivered=0,mode='revoke';
  const gateway=new QQGateway({appId:'123',appSecret:'test'},{allowReply:()=>allowed},{async api(path){
    if(path==='/app/getAppAccessToken')return {access_token:'tmp'};
    if(path.endsWith('/files')){
      if(mode==='revoke')allowed=false;
      if(mode==='upload')throw Error('private detail');
      return {file_info:'opaque'};
    }
    delivered++;
    throw Error('receipt lost');
  }});
  t.after(()=>gateway.close());
  const voice={type:'voice',data:await qqVoice(fixture(),signal())};
  const reply={groupId:room,sourceIds:['m'],replyToId:'m',segments:[voice]};
  for(const extra of [voice,{type:'text',text:'x'},{type:'image',data:Buffer.alloc(4)}])
    await assert.rejects(gateway.send({...reply,segments:[voice,extra]},signal()),{code:'QQ_MEDIA'});
  assert.throws(()=>onebot({selfId:'1',groups:['2']},{...reply,groupId:'ob11:1:group:2'}));
  await assert.rejects(gateway.send(reply,signal()),{code:'QQ_DENIED'});
  allowed=true;
  mode='upload';
  await assert.rejects(gateway.send(reply,signal()),{code:'QQ_VOICE_UPLOAD'});
  mode='lost';
  await assert.rejects(gateway.send(reply,signal()),{code:'QQ_SEND'});
  assert.equal(delivered,1);
});

test('local TTS is opt-in, fixed to loopback and sends only the selected transcript to the configured Base voice',async t=>{
  let mode='ok';
  const bodies=[];
  const local=createServer(async(req,res)=>{
    if(req.url==='/v1/models')return res.end('{"data":[{"id":"other"},{"id":"qwen3-tts","root":"fixture-Base"}]}');
    if(req.url==='/v1/audio/voices')return res.end(mode==='missing'?'{"voices":[]}':'{"voices":["demo"]}');
    if(req.url!=='/v1/audio/speech')return res.writeHead(404).end();
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks)));
    if(mode==='redirect')return res.writeHead(302,{location:'https://example.invalid'}).end();
    if(mode==='large')return res.writeHead(200,{'content-length':6291457}).end();
    if(mode==='timeout')return;
    if(mode==='long'){
      const data=Buffer.alloc(44+48000*2*55);
      fixture().copy(data);
      data.writeUInt32LE(48000,24);
      data.writeUInt32LE(96000,28);
      data.writeUInt32LE(0xffffffff,4);
      data.writeUInt32LE(0xffffffff,40);
      return res.end(data);
    }
    res.end(fixture());
  });
  local.listen(0,'127.0.0.1');
  await once(local,'listening');
  t.after(()=>{local.closeAllConnections();local.close();});
  const root=folder(t),file=join(root,'voice.local.json');
  writeFileSync(join(root,'harness.json'),'{}');
  initLocalConfig(root);
  assert.equal(localVoice(file),undefined);
  writeFileSync(file,JSON.stringify({enabled:true,voice:'demo',port:local.address().port,timeoutSeconds:1}));
  initLocalConfig(root);
  assert.equal(JSON.parse(readFileSync(file)).voice,'demo');
  const provider=localVoice(file);
  assert.deepEqual(await provider.synthesize('测试',signal()),fixture());
  assert.deepEqual(bodies,[{model:'qwen3-tts',task_type:'Base',language:'Chinese',voice:'demo',input:'测试',response_format:'wav'}]);
  for(mode of ['missing','redirect','large','timeout'])
    await assert.rejects(provider.synthesize('test',signal()),{code:'VOICE_SERVICE'});
  assert.equal(bodies.length,4);
  mode='long';
  const pending=provider.synthesize('较长的语音',signal());
  await assert.rejects(provider.synthesize('第二次',signal()),{code:'VOICE_BUSY'});
  const wav=await pending;
  assert.ok(wav.length>4*1024*1024);
  assert.ok(getDuration(await qqVoice(wav,signal()))>0);
  await assert.rejects(qqVoice(wav.subarray(0,-1),signal()),{code:'QQ_VOICE_FORMAT'});
  wav.writeUInt32LE(24000,24);
  await assert.rejects(qqVoice(wav,signal()),{code:'QQ_VOICE_FORMAT'});
});

test('Main chooses speech without a keyword, same-room chat continues, and only the spoken transcript reaches history',async()=>{
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  const sent=[];
  const models=router((r,d)=>{
    assert.match(r.system,/reply_voice/);
    assert.ok(r.tools.some(t=>t.name==='reply_voice'));
    assert.deepEqual(d.voiceReply,{tool:'reply_voice',available:true});
    return d.triggerIds.at(-1)==='one'?{voice:true,text:'晚上好呀'}:{text:'文字回答'};
  });
  const host=new Harness(config,{models,voice:{async synthesize(text){started.resolve(text);return pending.promise;}},
    output:{async send(reply){sent.push(reply);return {id:'bot-'+sent.length};}}});
  const ask=id=>host.receive({id,groupId:room,userId:'a',mentionedBot:true,text:'今天怎么样'});
  ask('one');
  assert.equal(await started.promise,'晚上好呀');
  await host.scheduler.idle();
  assert.equal(sent.length,0);
  ask('two');
  await host.scheduler.idle();
  assert.equal(sent[0].segments[0].text,'文字回答');
  pending.resolve(fixture());
  await host.flush();
  assert.equal(sent.length,2);
  assert.equal(sent[1].replyToId,'one');
  assert.equal(sent[1].segments[0].type,'voice');
  for(const table of [host.gateHistories,host.mainHistories]){
    const h=table.get(room).snapshot();
    assert.equal(JSON.parse(h.rows.at(-1)).text,'晚上好呀');
    assert.equal(JSON.parse(h.rows.at(-1)).attachments[0].kind,'audio/silk');
    assert.doesNotMatch(JSON.stringify(h),/base64|\\bRIFF\\b|Buffer/);
  }
  assert.equal(answerSchema.safeParse({voice:true,text:'bad',webFetch:{prompt:'do a search'}}).success,false);
  assert.equal(answerSchema.safeParse({voice:true}).success,false);
});

test('revocation or disconnection cancels a pending voice without any audio or text fallback',async()=>{
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  const sent=[];
  const host=new Harness(config,{models:router(()=>({voice:true,text:'测试'})),
    voice:{async synthesize(_,abort){started.resolve(abort);return pending.promise;}},
    output:{async send(reply){sent.push(reply);}}});
  host.receive({id:'1',groupId:room,userId:'a',mentionedBot:true,text:'hello'});
  const abort=await started.promise;
  host.cancelGroups(()=>true);
  assert.ok(abort.aborted);
  pending.resolve(fixture());
  await host.flush();
  assert.equal(sent.length,0);
});

test('controller only enables voice in authorized QQ chats, archives the hash, falls back before send and does not double-send',async t=>{
  let hooks,mode='ok';
  const sent=[],syntheses=[];
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('bot');});
  t.mock.method(QQGateway.prototype,'groupScope',async()=> 'all');
  t.mock.method(QQGateway.prototype,'groupName',async()=> 'fixture');
  t.mock.method(QQGateway.prototype,'send',async reply=>{
    sent.push(reply.segments[0].type);
    if(mode==='lost')throw new BridgeError('QQ_SEND','no receipt');
    if(mode==='upload'&&reply.segments[0].type==='voice')throw new BridgeError('QQ_VOICE_UPLOAD','failed');
    return {id:'sent-'+sent.length};
  });
  const panel=new Controller({config,models:router(()=>({voice:true,text:'晚安'})),file:join(folder(t),'admin.local.json'),
    allowSend:true,initialUrl:'ws://127.0.0.1:6700',perPeer:true,
    voice:{async synthesize(text){syntheses.push(text);if(mode==='failed')throw Error('private detail');return fixture();}}});
  t.after(()=>panel.shutdown());
  await panel.action('qq-connect',{appId:'123',appSecret:'fixture'});
  const push=async id=>{
    const f=translate('123','GROUP_AT_MESSAGE_CREATE',{id,group_openid:'G',author:{member_openid:'alice'},
      timestamp:new Date().toISOString(),content:'你好'});
    hooks.receive(f.peer,f.message,f.images,f.sender);
    await panel.live.flush();
  };
  const access=reply=>panel.action('qq-mode',{appId:'123',kind:'group',id:'G',read:true,reply});
  await push('discovery');await access(false);await push('read-only');
  assert.equal(syntheses.length,0);
  await access(true);await push('one');
  assert.equal(panel.snapshot().voiceEnabled,true);
  const group=panel.snapshot().dialogues[0].key;
  const record=panel.groupMessages({group}).items[0];
  assert.equal(record.sender,null);
  assert.equal(record.text,'');
  assert.equal(record.media[0].kind,'audio');
  assert.match(record.media[0].sha256,/^[a-f0-9]{64}$/);
  const lastTurn=()=>JSON.parse(panel.live.mainHistories.get(room).snapshot().rows.at(-1));
  assert.equal(lastTurn().attachments[0].kind,'audio/silk');
  mode='upload';await push('two');
  assert.equal(lastTurn().attachments,undefined);
  assert.equal(lastTurn().text,'晚安');
  mode='failed';await push('three');
  assert.equal(lastTurn().attachments,undefined);
  mode='lost';await push('four');
  assert.deepEqual(sent,['voice','voice','text','text','voice']);
  assert.equal(panel.snapshot().counts.sent,3);
  assert.doesNotMatch(JSON.stringify(panel.snapshot()),/private detail|base64:|RIFF/);
});

test('a real Pi tool frame reaches group and private QQ replies, including a correction after a text turn', async()=>{
  const target={provider:'openai-codex',model:'gpt-6-luna',reasoning:'none',ready:true,images:true,search:false};
  const seen=[],spoken=[],sent=[];
  const runtime={
    getModel:(provider,id)=>({provider,id,reasoning:false,input:['text'],api:'openai-codex-responses'}),
    async completeSimple(model,ctx){
      const tools=ctx.tools?.map(t=>t.name)??[];
      const data=JSON.parse(ctx.messages.at(-1).content);
      seen.push(tools);
      const res={stopReason:'stop',usage:{input:50,output:10,totalTokens:60}};
      if(!tools.includes('reply_voice')){
        return {...res,content:[{type:'text',text:'{"reply":true,"reason":"直接请求","interestScore":9,"needRag":false}'}]};
      }
      assert.deepEqual(data.voiceReply,{tool:'reply_voice',available:true});
      if(data.triggerIds[0]==='one')return {...res,content:[{type:'text',text:'{"text":"先用文字说晚安"}'}]};
      if(data.triggerIds[0]==='two')assert.ok(data.messages.some(m=>m.isSelf&&m.text==='先用文字说晚安'));
      return {...res,stopReason:'toolUse',content:[{type:'toolCall',id:'v1',name:'reply_voice',arguments:{text:'晚安呀'}}]};
    },
  };
  const bridge=createPi({deepseek:false,openai:false},undefined,{runtime,selection:target});
  const provider=Object.assign(Object.create(PiProvider.prototype),{native:true,
    async exchange(method,params,abort,timeout,decode){
      const frame=requestSchema.parse({method,id:'fixture',params});
      const result=await bridge.complete(frame.params,abort);
      return decode(result,result.usage);
    },
  });
  const models=new ModelRouter(config,'deepseek',{'openai-codex':provider},undefined,target);
  const host=new Harness(config,{models,voice:{async synthesize(text){spoken.push(text);return fixture();}},
    output:{async send(reply){sent.push(reply);return {id:'receipt-'+sent.length};}}});
  for(const [id,text,explicit] of [['one','随便聊聊',false],['two','不对，刚刚要听你说',false],['three','晚安',true]]){
    host.receive({groupId:explicit?'qq:123:friend:alice':room,id,userId:'alice',text,explicit,mentionedBot:!explicit});
    await host.flush();
  }
  assert.deepEqual(seen,[[],['reply_voice'],[],['reply_voice'],[],['reply_voice']]);
  assert.deepEqual(sent.map(r=>[r.replyToId,r.segments[0].type]),[['one','text'],['two','voice'],['three','voice']]);
  assert.deepEqual(spoken,['晚安呀','晚安呀']);
});

test('reply_voice only accepts text for this Main turn, alongside initial scheduling without invoking both',async()=>{
  const selected={provider:'openai-codex',model:'fixture',ready:true,reasoning:'none',images:true,search:false};
  const call={type:'toolCall',id:'v1',name:'reply_voice',arguments:{text:'晚安'}};
  let content=[call],tools;
  const runtime={
    getModel:(provider,id)=>({provider,id,reasoning:false,input:['text'],api:'openai-codex-responses'}),
    async completeSimple(_,ctx){
      tools=ctx.tools;
      return {stopReason:'toolUse',content,usage:{input:2,output:2,totalTokens:4}};
    },
  };
  const pi=createPi({deepseek:false,openai:false},undefined,{runtime,selection:selected});
  const turn=mainTools.resolve({triggers:[{groupId:room}],voiceEnabled:true,scheduleEnabled:true},config.tools,'fixture');
  const run=async(extra={})=>{
    const response=await pi.complete({
    provider:selected.provider,model:selected.model,role:'main',tools:turn.specs,
    messages:[{role:'user',content:'sample'}],...extra,
  },signal());
    return turn.bind(response.toolCall);
  };
  assert.equal((await run()).name,'reply_voice');
  assert.deepEqual(tools.map(t=>t.name),['schedule_create','schedule_list','reply_voice']);
  assert.deepEqual(Object.keys(tools.at(-1).parameters.properties),['text']);
  for(const bad of [{role:'interest'},{jsonObject:true},{imageSha256:'a'.repeat(64)}]){
    await assert.rejects(run(bad),e=>['DISABLED','INVALID_REQUEST'].includes(e.code));
  }
  await assert.rejects(run({tools:turn.specs.filter(t=>t.name!=='reply_voice')}),{code:'INVALID_MAIN_SCHEMA'});
  for(const invalid of [[call,call],[call,{...call,name:'schedule_list'}],[{...call,argumentsError:'invalid'}],
    ...[{text:''},{text:'a'.repeat(121)},{text:'hello',voice:'other'},{text:'hello',groupId:'other'},
      {text:'hello',ref_audio:'https://invalid.example'}].map(args=>[{...call,arguments:args}])]){
    content=invalid;
    await assert.rejects(run(),{code:'INVALID_MAIN_SCHEMA'});
  }
});

test('restored Codex session keeps prior chat but takes the current voice tool on every request',async t=>{
  const dir=folder(t);
  const {provider,selection:target,requests}=await offlineCodex(t,'gpt-6.3-astra');
  const meter=new UsageMeter();
  const models=new ModelRouter({...config,persona:'模拟群成员',outputRetries:0},'deepseek',
    {'openai-codex':provider},event=>meter.record(event),target);
  const message=(id,text,isSelf=false)=>messageSchema.parse({
    groupId:room,id,userId:isSelf?'bot':'alice',text,isSelf,mentionedBot:!isSelf,
  });
  const ask=async(history,id,voiceEnabled)=>{
    const current=message(id,'试试语音');
    history.append(current);
    await models.ask('main',{mainHistory:history,triggers:[current],kind:'direct',voiceEnabled,
      scheduleEnabled:true},signal());
  };
  const oldStore=new ModelContexts(dir,7);
  const old=oldStore.open(room,'main');
  for(let i=0;i<100;i++)old.append(message('past-'+i,'归档测试，保留相同会话中的历史文字。'));
  await ask(old,'before',false);
  old.append(message('old-answer','以前没有语音功能',true));
  await oldStore.flush();
  assert.equal(oldStore.warning,'');
  const newStore=new ModelContexts(dir,7);
  const restored=newStore.open(room,'main');
  assert.equal(restored.restored,102);
  assert.equal(restored.cacheSessionId,old.cacheSessionId);
  await ask(restored,'enabled',true);
  await ask(restored,'disabled',false);
  await newStore.flush();
  const calls=requests().map(r=>({...r,input:r.messages.join(' '),turn:JSON.parse(r.messages.at(-1))}));
  assert.ok(calls.every(r=>r.id===old.cacheSessionId));
  assert.deepEqual(calls.map(r=>r.tools),[
    ['schedule_create','schedule_list'],
    ['schedule_create','schedule_list','reply_voice'],
    ['schedule_create','schedule_list'],
  ]);
  assert.match(calls[1].input,/以前没有语音功能/);
  assert.match(calls[1].input,/reply_voice/);
  const usage=meter.snapshot();
  assert.deepEqual(usage.recent.map(item=>item.voiceDeclared),[undefined,true,undefined]);
  assert.doesNotMatch(JSON.stringify(usage),/以前没有语音功能|reply_voice/);
  assert.equal(calls[1].turn.voiceReply.available,true);
  assert.equal(calls[2].turn.voiceReply,undefined);
  assert.doesNotMatch(calls[2].input,/reply_voice/);
  assert.doesNotMatch(JSON.stringify(restored.snapshot()),/reply_voice|schedule_create/);
});

test('a false local voice dependency is corrected before delivery without forcing speech or retrying ordinary refusals',async()=>{
  const sent=[],attempts=[],spoken=[];
  const models=router((req,data)=>{
    const id=data.triggerIds.at(-1);
    attempts.push(id);
    if(id==='refuse')return {text:'今天不想开口，陪你打字吧'};
    if(id==='other')return {text:'你的音频软件缺少 Sound 插件，可以看下设置。'};
    if(data.outputRetry){
      assert.match(data.outputRetry,/reply_voice/);
      assert.doesNotMatch(req.content,/上次就没接上/);
      if(id==='correct')return {text:'晚上好呀',voice:true};
      return {text:'没有 Sound 插件发不了语音'};
    }
    return {text:'上次就没接上 Sound 插件，暂时发不出语音'};
  });
  const host=new Harness(config,{models,voice:{async synthesize(text){spoken.push(text);return fixture();}},
    output:{async send(reply){sent.push(reply.segments[0]);return {id:'delivered-'+sent.length};}}});
  for(const id of ['correct','refuse','other','twice']){
    host.receive({id,groupId:room,userId:'a',mentionedBot:true,text:'再试试'});
    await host.flush();
  }
  assert.deepEqual(attempts,['correct','correct','refuse','other','twice','twice']);
  assert.deepEqual(spoken,['晚上好呀']);
  assert.deepEqual(sent.map(s=>s.type),['voice','text','text','text']);
  assert.match(sent[1].text,/不想开口/);
  assert.match(sent[2].text,/你的音频软件/);
  assert.doesNotMatch(sent[3].text,/Sound|缺少/);
  assert.doesNotMatch(JSON.stringify(host.mainHistories.get(room).snapshot()),/上次就没接上/);
});

test('speech requests queue across groups, obey revocation and fall back only at capacity',async()=>{
  const turn=mainTools.resolve({triggers:[{groupId:room}],voiceEnabled:true},config.tools,'fixture');
  const bind=text=>turn.bind({name:'reply_voice',arguments:{text}});
  assert.equal(bind('a'.repeat(120)).name,'reply_voice');
  for(const text of ['a\u0000b','x\u007fy','a'.repeat(121)])
    assert.throws(()=>bind(text),{code:'INVALID_MAIN_SCHEMA'});
  assert.equal(answerSchema.safeParse({voice:true,text:'普通语句'}).success,false);
  const start=Promise.withResolvers(),finish=Promise.withResolvers();
  const calls=[],sent=[];
  const host=new Harness(config,{
    models:router((_,data)=>({voice:true,text:data.triggerIds[0]})),
    voice:{async synthesize(text){calls.push(text);start.resolve();await finish.promise;return fixture();}},
    output:{async send(r){sent.push([r.replyToId,r.segments[0].type]);return {id:'bot-'+r.replyToId};}},
  });
  for (const id of ['A','B','C','D']) {
    host.receive({id,groupId:'qq:123:group:'+id,userId:'user',mentionedBot:true,text:'hello'});
    await host.scheduler.idle();
    if (id==='A') await start.promise;
  }
  assert.deepEqual(calls,['A']);
  assert.deepEqual(sent,[['D','text']]);
  host.cancelGroups(id=>id==='qq:123:group:B');
  finish.resolve();
  await host.flush();
  assert.deepEqual(calls,['A','C']);
  assert.deepEqual(sent,[['D','text'],['A','voice'],['C','voice']]);
});


test('the real Pi JSONL and Codex SSE adapter declare and decode reply_voice', {timeout:20000},async t=>{
  const {provider,selection,requests}=await offlineCodex(t);
  const result=await provider.complete({role:'main',system:'test',content:'voice',timeoutMs:5000,
    tools:mainTools.resolve({triggers:[{groupId:room}],voiceEnabled:true},config.tools,'fixture').specs,signal:signal()},{provider:selection.provider,model:selection.model,maxTokens:512});
  assert.equal(requests().length,1);
  assert.equal(requests()[0].voice,true);
  assert.deepEqual(result.declaredTools,['reply_voice']);
  assert.equal(result.text,'');
  assert.deepEqual(result.toolCall,{name:'reply_voice',arguments:{text:'晚上好'}});
});
