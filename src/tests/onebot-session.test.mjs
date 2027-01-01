import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {copyFileSync,mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {setTimeout as wait} from 'node:timers/promises';
import {Controller} from '../../bin/admin/controller.js';
import {ImageCache} from '../../bin/admin/images.js';
import {defaults} from '../../bin/harness/content/config.js';
import {ContentSettings} from '../../bin/admin/content-settings.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {loadConfig} from '../../bin/harness/config.js';
import {tool} from './tool-fixtures.mjs';
import {fixture} from './voice-fixture.mjs';

const {WebSocketServer}=createRequire(new URL('../../bin/package.json',import.meta.url))('ws');
const room='ob11:88:group:22';
const text=text=>({type:'text',data:{text}});
const at={type:'at',data:{qq:'88'}};
const picture={type:'image',data:{url:'https://gchat.qpic.cn/demo?rkey=not-for-model'}};
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
async function until(check) {
  for(let i=0;i<300;i++){if(check())return;await wait(10);}
  assert.fail('session did not advance');
}

test('OneBot routes granted group tools, reads a safe image, sends voice, honors quoted bot turns and repeats',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-ob-session-'));
  copyFileSync(new URL('../../config/harness.defaults.json',import.meta.url),join(root,'harness.defaults.json'));
  const config={...loadConfig(join(root,'harness.json')),directWindowMs:0};
  const calls=[],sent=[],downloads=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    const data=req.role==='vision'?{}:JSON.parse(req.content);
    calls.push({role:req.role,data,tools:req.tools?.map(t=>t.name)});
    if(req.role==='interest')return {text:'{"g":[true,"感兴趣",9]}'};
    if(req.role==='vision')return {text:'图片里有星星'};
    if(data.triggerIds.includes('3'))return tool('reply_voice',{text:'你好'});
    return {text:'{"text":"好的"}'};
  }}});
  writeFileSync(join(root,'content.local.json'),JSON.stringify(defaults));
  const content=new ContentSettings(join(root,'content.local.json'),models);
  const images=new ImageCache(join(root,'images'),config.imageCache,content.registry,async source=>{
    downloads.push(source.id);
    return png;
  });
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const address='ws://127.0.0.1:'+server.address().port;
  const panel=new Controller({config,models,file:join(root,'admin.local.json'),images,content,allowSend:true,
    initialUrl:address,voice:{synthesize:async()=>fixture()},webAgent:{available:()=>true,providerIds:()=>['pi'],stats:{}}});
  t.after(async()=>{
    await panel.shutdown();
    images.close();
    for(const peer of server.clients)peer.terminate();
    server.close();
    rmSync(root,{recursive:true,force:true});
  });
  const next=once(server,'connection');
  await panel.action('connect',{mode:'forward',url:address,groups:['22'],friends:['11'],token:'demo'});
  const [peer]=await next;
  peer.on('message',line=>{
    const {echo,action,params}=JSON.parse(line);
    if(action==='send_group_msg')sent.push(params.message);
    const data=action==='get_status'?{online:null,good:true}:action==='get_login_info'?{user_id:88}:{message_id:100+sent.length};
    peer.send(JSON.stringify({echo,data,retcode:0,status:'ok'}));
  });
  await until(()=>panel.snapshot().phase==='online');
  const push=async(id,message,user=11)=>{
    const n=panel.snapshot().counts.received;
    peer.send(JSON.stringify({time:Math.floor(Date.now()/1000),post_type:'message',message_type:'group',
      self_id:88,user_id:user,group_id:22,message_id:id,sender:{card:'群友'+user},message}));
    await until(()=>panel.snapshot().counts.received>n);
  };
  await push(1,[at,picture,text('未授权')]);
  assert.deepEqual(downloads,[]);
  assert.deepEqual(calls,[]);
  await panel.action('send-mode',{enabled:true});
  await push(2,[at,picture,text('看图 https://b23.tv/demo')]);
  await panel.live.flush();
  const first=calls.find(c=>c.role==='main');
  assert.ok(first);
  for(const name of ['profile_read','web_research','parse_share_card','inspect_image','reply_voice'])
    assert.ok(first.tools.includes(name),name);
  assert.equal(first.data.messages.at(-1).senderName,'群友11');
  assert.equal(first.data.imageOptions[0].messageId,'2');
  assert.equal(panel.live.messages.get(room,'2').attachments[0].description,'图片里有星星');
  assert.equal(downloads.length,1);
  assert.doesNotMatch(JSON.stringify(calls),/not-for-model/);
  assert.ok(panel.snapshot().members.rows.some(r=>r.card==='群友11'));
  await push(3,[{type:'reply',data:{id:101}},text('可以读出来吗')]);
  await panel.live.flush();
  const quote=calls.find(c=>c.role==='interest' && c.data.triggerIds.includes('3'));
  assert.equal(quote.data.kind,'direct');
  assert.equal(quote.data.messages.at(-1).repliesToBot,true);
  assert.equal(sent[1].at(-1).type,'record');
  const before=calls.length;
  await push(4,[text('复读')]);await push(5,[text('复读')],12);
  await panel.live.flush();
  assert.equal(sent.at(-1).at(-1).data.text,'复读');
  assert.equal(calls.length,before);
  const {dialogues,watchTargets}=panel.snapshot();
  assert.deepEqual(dialogues.map(d=>d.kind),['group']);
  const friend=watchTargets.find(r=>r.kind==='friend');
  assert.ok(friend.reply);
  await panel.action('watch-create',{group:friend.key,title:'公告',url:'https://example.com/notice',minutes:60});
  const watch=panel.snapshot().scheduledTasks.rows.find(r=>r.kind==='watch');
  assert.equal(watch.group,friend.scope);
  await panel.action('watch-cancel',{group:friend.key,id:watch.id});
  assert.equal(panel.snapshot().scheduledTasks.rows.some(r=>r.kind==='watch'),false);
  const group=dialogues[0].key;
  const path=join(root,'memory','activities.sqlite');
  mkdirSync(path,{recursive:true});
  assert.equal(panel.snapshot().activityWarnings.length,1);
  await push(6,[at,text('普通群问题')]);
  await panel.live.flush();
  assert.equal(sent.at(-1).at(-1).data.text,'好的');
  rmSync(path,{recursive:true});
  await panel.action('activity-create',{group,spec:{kind:'poll',title:'选一天',options:['周一','周二']}});
  assert.deepEqual(panel.snapshot().activityWarnings,[]);
  const id=panel.snapshot().activities[0].id;
  const prior=calls.length;
  const vote=choice=>[text('投票 #'+id+' '+choice)];
  await push(7,vote(2),11);
  await push(8,vote(2),12);
  await panel.live.flush();
  assert.deepEqual(panel.snapshot().activities[0].detail.counts,[0,2]);
  await push(9,vote(1),11);
  await push(10,vote(2),13);
  await panel.live.flush();
  assert.deepEqual(panel.snapshot().activities[0].detail.counts,[1,2]);
  assert.equal(calls.length,prior);
  assert.ok(!sent.some(parts=>parts.at(-1).data.text?.startsWith('投票 #')));
  peer.send(JSON.stringify({post_type:'notice',notice_type:'group_recall',time:123456,
    self_id:88,user_id:11,group_id:22,message_id:9,operator_id:11}));
  await until(()=>panel.snapshot().activities[0].detail.counts[0]===0);
  await panel.action('send-mode',{enabled:false});
  await push(11,[at,picture,text('已撤销')]);
  assert.equal(downloads.length,1);
  assert.equal(calls.length,prior);
  assert.equal(panel.live.messages.get(room,'11'),undefined);
});

test('out-of-order worker snapshots cannot reinstate revoked sending or a disconnected OneBot grant',async()=>{
  const {OneBotRecovery}=await import('../../bin/admin/runtime/ipc.js');
  const recovery=new OneBotRecovery();
  const stale={token:'fixture',binding:'user',grant:1,user:'88',sending:true};
  recovery.update(stale);
  recovery.requested(2,{kind:'post',action:'send-mode',body:{enabled:false}});
  recovery.update(stale);
  assert.equal(recovery.session.sending,false);
  recovery.update({...stale,grant:3});
  assert.equal(recovery.session.sending,true);
  recovery.requested(4,{kind:'post',action:'disconnect',body:{}});
  recovery.update({...stale,grant:3});
  assert.equal(recovery.session,undefined);
  recovery.update({...stale,grant:5,sending:false});
  assert.equal(recovery.session.sending,false);
  assert.equal(JSON.stringify(recovery),'{}');
});

test('late reply links evict a recalled descendant from both live model timelines',async t=>{
  const base=mkdtempSync(join(tmpdir(),'pot-ob-late-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const cfg={...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0};
  const frame={time:Math.floor(Date.now()/1000),self_id:88,user_id:11,group_id:22};
  const event=(id,message)=>({...frame,post_type:'message',message_type:'group',message_id:id,message});
  const quote=id=>({type:'reply',data:{id}});
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const addr='ws://127.0.0.1:'+server.address().port;
  const requests=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    requests.push([req.role,req.content]);
    return {text:req.role==='interest'?'{"g":[true,"直接请求",9]}':'{"text":"reply"}'};
  }}});
  const panel=new Controller({config:cfg,models,file:join(base,'admin.local.json'),allowSend:true,initialUrl:addr});
  try{
    const next=once(server,'connection');
    await panel.action('connect',{url:addr,mode:'forward',groups:['22'],friends:[],token:'fixture'});
    const [ws]=await next;let reply=100;
    ws.on('message',raw=>{const {echo,action}=JSON.parse(raw);
      ws.send(JSON.stringify({echo,status:'ok',retcode:0,data:action==='get_status'?{online:true}:action==='get_login_info'?{user_id:88}:{message_id:++reply}}));
    });
    await until(()=>panel.snapshot().phase==='online');await panel.action('send-mode',{enabled:true});
    ws.send(JSON.stringify({...frame,post_type:'notice',notice_type:'group_recall',message_id:10,operator_id:11}));
    ws.send(JSON.stringify(event(30,[quote(20),at,text('leaf-unique-AX30')])));
    await until(()=>panel.live.messages.get(room,'30'));await panel.live.flush();
    assert.match(JSON.stringify(requests),/leaf-unique-AX30/);
    requests.length=0;
    ws.send(JSON.stringify(event(20,[quote(10),text('hidden connector')])));
    ws.send(JSON.stringify(event(60,[at,text('other topic')])));
    await until(()=>panel.live.messages.get(room,'60'));await panel.live.flush();
    assert.equal(panel.live.messages.get(room,'30'),undefined);
    assert.ok(requests.some(([role])=>role==='main'));
    assert.doesNotMatch(JSON.stringify(requests),/leaf-unique-AX30|hidden connector/);
  }finally{await panel.shutdown();for(const c of server.clients)c.terminate();server.close();}
});
