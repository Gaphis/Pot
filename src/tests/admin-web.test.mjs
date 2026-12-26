import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as tick} from 'node:timers/promises';
import {createRequire} from 'node:module';
import {stickerPanel} from '../../bin/admin/web/stickers.js';
import {archivePanel} from '../../bin/admin/web/archive.js';
import {usagePanel} from '../../bin/admin/web/usage.js';
import {UsageMeter} from '../../bin/harness/usage.js';
import {Controller} from '../../bin/admin/controller.js';
import {loadConfig} from '../../bin/harness/config.js';
import {interestPanel} from '../../bin/admin/web/interest.js';
import {memberPanel} from '../../bin/admin/web/members.js';
import {connectionPanel} from '../../bin/admin/web/connection.js';
import {drawingPanel} from '../../bin/admin/web/drawings.js';
import {createLabels, $} from '../../bin/admin/web/dom.js';
import {AdminEvents} from '../../bin/admin/events.js';
import {createClient} from '../../bin/admin/web/client.js';
import {messagePanel} from '../../bin/admin/web/messages.js';
import {piLogin} from '../../bin/admin/web/pi-login.js';
import {dashboard} from '../../bin/admin/web/dashboard.js';
import {restartPanel} from '../../bin/admin/web/reboot.js';
import {showScheduledTasks} from '../../bin/admin/web/schedules.js';
import {directRouter} from './role-fixtures.mjs';

const {createWindow}=createRequire(new URL('../../bin/package.json',import.meta.url))('@mixmark-io/domino');
const html=readFileSync(new URL('../../bin/admin/web/index.html',import.meta.url),'utf8');

// Exercise the shipped UI and markup with the existing offline DOM parser.
// Only polyfill browser primitives that the parser does not implement.
function page(t,source=html) {
  const win=createWindow(source,'http://127.0.0.1:8787/');
  const globals={window:win,document:win.document,location:win.location,confirm:()=>true,navigator:{clipboard:{}}};
  for(const [key,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(old)Object.defineProperty(globalThis,key,old);else delete globalThis[key];});
  }
  for(const node of Array.from(document.querySelectorAll('*'))){
    const data=Object.fromEntries(Array.from(node.attributes).filter(a=>a.name.startsWith('data-'))
      .map(a=>[a.name.slice(5),a.value]));
    Object.defineProperty(node,'dataset',{value:data,configurable:true});
  }
  const proto=win.Element.prototype;
  if (!('dataset' in proto)) Object.defineProperty(proto,'dataset',{get(){
    const data={};
    Object.defineProperty(this,'dataset',{value:data,configurable:true});
    return data;
  },configurable:true});
  for (const [tag,method,child] of [
    ['table','createTHead','thead'], ['table','createTBody','tbody'],
    ['thead','insertRow','tr'], ['tbody','insertRow','tr'], ['tr','insertCell','td'],
  ]) {
    const prototype=Object.getPrototypeOf(document.createElement(tag));
    prototype[method] ??= function(){return this.appendChild(document.createElement(child));};
  }
  proto.append ??= function(...nodes){for(const node of nodes)this.appendChild(node);};
  proto.replaceChildren ??= function(...nodes){this.textContent='';this.append(...nodes);};
  for(const list of [$('modes')?.children,$('period')?.children,document.querySelectorAll('button')].filter(Boolean)){
    const listProto=Object.getPrototypeOf(list);
    listProto[Symbol.iterator] ??= Array.prototype[Symbol.iterator];
  }
  t.mock.timers.enable({apis:['setTimeout']});
}

test('the sticker page loads only when visible, edits scoped tags and clears previews on navigation',async t=>{
  page(t);
  const digest='b'.repeat(64),tags='<b>猫咪</b>';
  const requests=[],actions=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push([url,options.body]);
    return url.endsWith('/sticker-list')
      ? Response.json({more:false,items:[{digest,tags,scope:'global',enabled:1,favorite:0,
          uses:3,week:1,seen:2,format:'png',expires:Date.now()+10000}]}) : new Response('preview');
  });
  const render=stickerPanel({act:async(...args)=>{actions.push(args);return true;}},createLabels());
  const state={archiveGroups:[],instanceId:'one',stickerRevision:1,
    stickerStats:{offered:12,selected:4,matched:3,delivered:2}};
  render(state,'overview');
  assert.deepEqual(requests,[]);
  render(state,'stickers');
  await tick();
  assert.equal(requests[0][0],'/api/sticker-list');
  assert.equal(requests[1][0],'/api/stickers/global/'+digest);
  assert.match($('stickerStats').textContent,/可用 12 次，选择 4 次，匹配 3 次，送达 2 次（不含复读）/);
  const grid=$('stickerGrid');
  assert.equal(grid.querySelector('b'),null);
  assert.match(grid.textContent,/发送 3 次/);
  assert.match(grid.textContent,/近 7 天发送 1 次/);
  const input=grid.querySelector('input');
  assert.equal(input.value,tags);
  input.value='开心';
  await grid.querySelector('button').onclick();
  assert.deepEqual(actions[0].slice(0,2),['sticker-update',{scope:'global',digest,tags:'开心',enabled:true,favorite:false}]);
  render(state,'overview');
  await tick();
  assert.equal(grid.children.length,0);
});

test('the connection panel shows suspended permissions, permits revocation only and unlocks after reconnect',t=>{
  page(t);
  const calls=[], labels=createLabels();
  const render=connectionPanel({act:(...args)=>calls.push(args)},labels);
  const data={official:true,managed:true,phase:'retrying',revocationOnly:true,modelReady:true,allowSend:true,
    config:{url:'ws://127.0.0.1:6700/',groups:[],friends:[]},qq:{appId:'123'},counts:{received:4,sent:1,replies:1},
    peers:[],observations:[],saved:{},dialogues:[{id:'G',kind:'group',read:true,reply:false,requestedReply:true}]};
  labels.refresh(data.dialogues);
  render(data,true);
  assert.equal($('qqAccess').hidden,false);
  assert.match($('dialogues').textContent,/仅可撤销/);
  const buttons=()=>Array.from($('dialogues').querySelectorAll('button'));
  assert.deepEqual(buttons().map(b=>b.disabled),[false,false]);
  buttons()[1].onclick();
  assert.deepEqual(calls[0].slice(0,2),['qq-mode',{appId:'123',id:'G',kind:'group',read:true,reply:false}]);
  buttons()[0].onclick();
  assert.equal(calls[1][1].read,false);
  assert.equal(calls[1][1].reply,false);
  data.dialogues[0].requestedReply=false;
  render(data,false);
  assert.deepEqual(buttons().map(b=>b.disabled),[false,true]);
  data.dialogues[0].read=false;
  render(data,false);
  assert.deepEqual(buttons().map(b=>b.disabled),[true,true]);
  render({...data,phase:'online',revocationOnly:false},false);
  assert.equal(buttons()[0].disabled,false);
  assert.doesNotMatch($('dialogues').textContent,/仅可撤销/);
});

test('legacy QQ and OneBot can revoke auto-reply even without an identity during recovery',t=>{
  page(t);
  const calls=[];
  const render=connectionPanel({act:(...args)=>calls.push(args)},createLabels());
  const data={managed:false,phase:'waiting',suspendedSending:true,allowSend:false,sending:false,
    config:{mode:'reverse',url:'ws://127.0.0.1:6700/',groups:[],friends:[]},qq:{appId:'123'},
    counts:{received:0,sent:0,replies:0},peers:[],observations:[],saved:{},dialogues:[]};
  for(const official of [false,true]){
    render({...data,official,phase:official?'retrying':'waiting'},true);
    assert.equal($('auto').hidden,false);
    assert.match($('auto').textContent,/取消恢复/);
    $('auto').onclick();
    assert.deepEqual(calls.at(-1),['send-mode',{enabled:false}]);
  }
  render({...data,suspendedSending:false},false);
  assert.equal($('auto').hidden,true);
});

test('member panel separates model usage from the group mention limit and preserves an unsaved limit across polls',async t=>{
  page(t);
  const calls=[];
  const render=memberPanel({act:async(...args)=>{calls.push(args);return true;}},createLabels());
  const data={dialogues:[{profiles:[{pending:0},{pending:3}]}],
    usage:{today:{memory:{calls:39}}},profileRefresh:{hours:6,mentionDailyRequests:8,warning:'',editable:true}};
  render(data);
  assert.match($('profileQueue').textContent,/按需更新.*39 次.*1 人待处理/);
  assert.match($('profileLimitForm').textContent,/群内 @ 刷新上限/);
  assert.equal($('profileLimit').value,'8');
  assert.equal($('profileLimitSave').disabled,true);
  $('profileLimit').value='64';
  $('profileLimit').oninput();
  render(data);
  assert.equal($('profileLimit').value,'64');
  await $('profileLimitForm').onsubmit({preventDefault(){}});
  assert.deepEqual(calls[0].slice(0,2),['profile-limit',{previous:8,next:64}]);
  render({...data,profileRefresh:{...data.profileRefresh,mentionDailyRequests:64,warning:''}});
  assert.equal($('profileLimitSave').disabled,true);
  assert.doesNotMatch($('profileQueue').textContent,/零点恢复/);
  render({dialogues:[]});
  assert.equal($('profileLimitForm').hidden,true);
});

test('delta polls rotate entries, clear stale media and logs, and preserve unchanged usage',async t=>{
  page(t);
  const events=new AdminEvents(),usage={today:{calls:1}},views=[];
  for(let i=0;i<50;++i) events.record('live','note',String(i));
  events.record('log','note','log');
  const client=createClient(data=>views.push(data));
  t.mock.method(globalThis,'fetch',async(path,{headers})=>{
    const info={version:events.version,instanceId:'worker',usageRevision:4};
    if (!views.length) return Response.json({...info,entries:events.entries,usage});
    assert.equal(headers['X-Pot-Delta'],'worker:4');
    const base=+headers['X-Pot-Version'];
    return Response.json({...info,entryDelta:{base,...events.since(base)}});
  });
  await client.poll();
  const images=[];
  events.record('live','note','new','',images);
  events.clear('log');
  assert.equal(events.since(views[0].version).live.append.length,1);
  await client.poll();
  assert.equal(views[1].entries.live.length,50);
  assert.equal(views[1].entries.live[0].text,'1');
  assert.deepEqual(views[1].entries.live.at(-1).images,[]);
  events.addImage(images,{digest:'demo'});
  events.record('live','note','later');
  assert.equal(events.since(views[1].version).live.updates[0].index,48);
  await client.poll();
  assert.equal(views[2].entries.live.at(-2).images[0].digest,'demo');
  assert.deepEqual(views[1].entries.live.at(-1).images,[]);
  assert.deepEqual(views[1].entries.log,[]);
  assert.equal(views[1].usage,views[0].usage);
  events.expireMedia(Date.now()+8*86400000);
  await client.poll();
  assert.equal(views[3].entries.live.at(-2).images,undefined);
  assert.equal(views[3].entries.live.length,50);
});

test('a stale admin poll cannot restore a revoked permission after POST',async t=>{
  page(t);
  const updates=[], requests=[], late=Promise.withResolvers();
  const client=createClient(data=>updates.push(data.version));
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    requests.push({path,...options});
    return requests.length===2 ? late.promise : Response.json({version:requests.length});
  });
  await client.poll();
  const poll=client.poll();
  assert.equal(await client.act('qq-mode',{read:false,reply:false}),true);
  late.resolve(Response.json({version:2}));
  await poll;
  assert.deepEqual(updates,[1,3]);
  assert.equal(requests[1].headers['X-Pot-Version'],'1');
  assert.equal(requests[2].headers['X-Pot'],'admin');
  assert.equal(requests[2].method,'POST');
  assert.equal(client.busy,false);
});

test('drawing panel only registers the copied value on submission and never renders a secret',async t=>{
  page(t);
  let copied;
  navigator.clipboard.writeText=async value=>{copied=value;};
  const calls=[];
  const render=drawingPanel({act:async(...args)=>{calls.push(args);return true;}});
  render({drawTokens:{rows:[]}});
  await $('drawGenerate').onclick();
  assert.match(copied,/^[a-f0-9]{32}$/);
  assert.equal(calls.length,0);
  await $('drawForm').onsubmit({preventDefault(){}});
  assert.deepEqual(calls[0].slice(0,2),['draw-token-add',{token:copied}]);
  assert.equal($('drawToken').value,'');
  render({drawTokens:{rows:[{fingerprint:'abcdef',id:1,created:1000}]}});
  assert.ok(!document.body.textContent.includes(copied));
  $('drawRows').querySelector('button').onclick();
  assert.equal(calls[1][0],'draw-token-revoke');
});

test('schedule panel updates counts and renders labels as plain text',t=>{
  page(t);
  const label='<b>group</b>';
  const labels={scopeTitle:()=>label};
  showScheduledTasks({sending:true,official:true,scheduledTasks:{rows:[
    {id:'a',status:'waiting',kind:'reminder',due:Date.now()},
    {id:'b',status:'running',kind:'agent',due:null},
  ]}},labels);
  assert.match($('scheduleCount').textContent,/待执行 1.*执行中 1/);
  assert.ok($('scheduleRows').textContent.includes(label));
  assert.equal($('scheduleRows').querySelector('b b'),null);
  showScheduledTasks({sending:false},labels);
  assert.equal($('scheduleRows').textContent,'');
  assert.match($('scheduleNote').textContent,/等待会话/);
});

test('console bootstrap renders the real controller snapshot and escapes group text',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-web-console-'));
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  const panel=new Controller({config,models:directRouter(config),file:join(root,'admin.local.json'),
    initialUrl:'ws://127.0.0.1:6700/',allowSend:false,perPeer:true});
  t.after(async()=>{await panel.shutdown();rmSync(root,{force:true,recursive:true});});
  const data={...panel.snapshot(),profile:'pi',model:'offline',provider:'fixture',piWeb:false};
  data.entries.live.push({time:Date.now(),text:'<b>群消息</b>',type:'user',label:'群聊'});
  page(t);
  $('usage').open=true;
  t.mock.method(globalThis,'setInterval',()=>0);
  t.mock.method(globalThis,'fetch',async path=>{
    assert.equal(path,'/api/state');
    return Response.json(data);
  });
  await import('../../bin/admin/web/app.js');
  await tick();
  assert.equal($('phase').textContent,'未连接');
  assert.equal($('proxy').textContent,data.proxy==='direct'?'QQ 直连':'QQ 代理');
  assert.ok($('messages').textContent.includes('<b>群消息</b>'));
  assert.ok(!$('messages').innerHTML.includes('<b>群消息</b>'));
  assert.equal($('profile').textContent,'offline');
  assert.match($('calls').textContent,/模型调用 0 次/);
});

test('message panel renders nested media, visual evidence and only public HTTP link protocols',t=>{
  page(t);
  const render=messagePanel({act:()=>{}},createLabels());
  const live=[
    {time:1,type:'user',text:'图片',label:'群聊',nested:{
      rows:[{kind:'quote',path:'1',text:'引用'},{kind:'message',path:'1.1',text:'<script>fixture</script>'}],
      attachments:[{path:'1.1',kind:'image/gif'}]},
      images:[{summary:'动图摘要',frames:4,samples:2,reused:true}]},
    {time:2,type:'note',text:'识别',check:{status:'album',items:[{index:1,status:'observed',basis:'小猫'}]}},
    {time:3,type:'note',text:'查证',search:{query:'公开资料',links:[
      {url:'https://example.org/docs',title:'来源'},
      {url:'javascript:void(0)',title:'不可点击'},
    ]}},
  ];
  render({entries:{live},aggregation:{windowMs:15000,maxBatch:20,maxWaitMs:15000,directWindowMs:3000,maxDirectWaitMs:9000},background:[]});
  assert.match($('aggregation').textContent,/15 秒.*20 条.*3 秒.*9 秒/);
  assert.match($('messages').textContent,/动图摘要/);
  assert.match($('messages').textContent,/小猫/);
  assert.equal($('messages').querySelector('script'),null);
  const links=$('messages').querySelectorAll('a');
  assert.equal(links.length,1);
  assert.equal(links[0].getAttribute('rel'),'noopener noreferrer');
});

test('Pi login sends its ticket only to its own local frame and ignores unrelated windows',async t=>{
  page(t);
  const calls=[],posts=[];
  let receive;
  const child={postMessage:(...args)=>posts.push(args)};
  Object.defineProperty($('piFrame'),'contentWindow',{value:child});
  Object.defineProperty($('piPanel'),'showModal',{value:()=>{$('piPanel').open=true;}});
  t.mock.method(window,'addEventListener',(type,handler)=>{if(type==='message')receive=handler;});
  t.mock.method(globalThis,'fetch',async(path,opts)=>{
    calls.push([path,JSON.parse(opts.body)]);
    return Response.json({ticket:'fixture-ticket',port:9000});
  });
  const render=piLogin({exclusive:()=>assert.fail('foreign apply')});
  render({piWeb:true,provider:'fixture',model:'local',modelReady:true});
  await $('piOpen').onclick();
  $('piFrame').onload();
  assert.equal(posts[0][0].ticket,'fixture-ticket');
  assert.equal(posts[0][1],'http://127.0.0.1:9000');
  await receive({origin:'http://127.0.0.1:9001',source:child,data:'pi-apply'});
  await receive({origin:posts[0][1],source:{},data:'pi-apply'});
  await receive({origin:posts[0][1],source:child,data:'pi-ready'});
  assert.equal($('piFrame').hidden,false);
  $('piPanel').onclose();
  assert.equal($('piFrame').hasAttribute('src'),false);
  assert.deepEqual(calls.map(c=>c[0]),['/api/pi-session','/api/pi-session-close']);
  assert.ok(!document.body.textContent.includes('fixture-ticket'));
});

test('role rows open the selected inline editor only on demand and never send its ticket to the login frame',async t=>{
  page(t);
  const calls=[],posts=[];
  const child={postMessage:(...args)=>posts.push(args)};
  const frame=$('roleFrame');
  Object.defineProperty(frame,'contentWindow',{value:child});
  let receive;
  t.mock.method(window,'addEventListener',(name,handler)=>{if(name==='message')receive=handler;});
  t.mock.method(globalThis,'fetch',async(path,opts)=>{
    calls.push([path,JSON.parse(opts.body)]);
    return Response.json({ticket:'role-ticket',port:9012});
  });
  const pi=piLogin({exclusive:()=>assert.fail('unexpected restart')});
  const overview=dashboard({entries:[]},pi.editRole);
  const data={entries:{live:[]},agentModels:{interest:{model:'fixture',provider:'test',ready:true,reasoning:'low'}}};
  pi(data);overview(data);
  assert.equal($('roleList').querySelector('button'),null);
  data.piWeb=true;
  pi(data);overview(data);
  assert.equal(calls.length,0);
  await $('roleList').querySelector('[aria-label="调整兴趣门控模型"]').onclick();
  assert.equal($('roleList').hidden,true);
  assert.equal($('piFrame').hasAttribute('src'),false);
  $('piFrame').onload();
  frame.onload();
  assert.equal(posts.length,1);
  const [[message,origin]]=posts;
  assert.equal(origin,'http://127.0.0.1:9012');
  assert.equal(message.ticket,'role-ticket');
  assert.equal(message.view,'agents');
  assert.equal(message.role,'interest');
  await receive({source:{},origin,data:'pi-apply'});
  await receive({source:child,origin,data:'pi-ready'});
  await receive({source:child,origin,data:'pi-dirty'});
  pi(data);overview(data);
  assert.equal(frame.hidden,false);
  const confirm=t.mock.method(globalThis,'confirm',()=>false);
  assert.equal(pi.leaveRoles(),false);
  $('roleCancel').onclick();
  assert.equal(frame.hidden,false);
  confirm.mock.mockImplementation(()=>true);
  $('roleCancel').onclick();
  assert.equal(frame.hasAttribute('src'),false);
  assert.equal($('roleList').hidden,false);
  assert.deepEqual(calls,[['/api/pi-session',{}],['/api/pi-session-close',{ticket:'role-ticket'}]]);
  await receive({source:child,origin,data:'pi-apply'});
  await $('roleEdit').onclick();
  assert.equal(pi.leaveRoles(),true);
  assert.equal(frame.hasAttribute('src'),false);
  assert.equal(calls.at(-1)[0],'/api/pi-session-close');
});

test('gate sliders keep unsaved changes across polls, preview locally and resolve conflicts before saving',async t=>{
  page(t);
  const defaults={proactiveInterestThreshold:8,continuationInterestThreshold:5,directInterestThreshold:5,gateOutputRetries:3};
  let saved={...defaults};
  const calls=[];
  const snapshot=()=>({interest:{values:saved,defaults,editable:true,mentionBonus:1}});
  const render=interestPanel({async act(action,body){
    calls.push({action,body});
    saved=body.next;
    render(snapshot());
    return true;
  }});
  render(snapshot());
  const slider=$('proactiveInterestThreshold');
  const retries=$('gateOutputRetries');
  assert.equal(retries.value,'3');
  assert.equal(retries.disabled,false);
  assert.equal($('gateSave').disabled,true);
  assert.equal(slider.value,'8');
  assert.match($('sampleResults').textContent,/@ 或点名 · 新话题7 分，保持旁听/);
  $('sampleScore').value='7';
  $('sampleScore').oninput();
  assert.match($('sampleResults').textContent,/@ 或点名 · 新话题8 分，可参与/);
  slider.value='4';
  slider.oninput();
  assert.match($('sampleResults').textContent,/可以参与/);
  render(snapshot());
  assert.equal(slider.value,'4');
  assert.equal($('gateSave').disabled,false);
  saved={...saved,continuationInterestThreshold:7};
  render(snapshot());
  assert.equal(slider.value,'4');
  assert.equal($('gateSave').disabled,true);
  assert.equal($('gateNotice').hidden,false);
  $('gateUndo').onclick();
  assert.equal($('continuationInterestThreshold').value,'7');
  $('gateDefault').onclick();
  assert.equal(calls.length,0);
  await $('gateForm').onsubmit({preventDefault(){}});
  assert.deepEqual(calls,[{action:'interest-settings',body:{previous:{...defaults,continuationInterestThreshold:7},next:defaults}}]);
  assert.equal($('gateSave').disabled,true);
  assert.equal($('gateNotice').hidden,true);
  retries.value='0';
  retries.onchange();
  render(snapshot());
  assert.equal(retries.value,'0');
  assert.equal($('gateSave').disabled,false);
  await $('gateForm').onsubmit({preventDefault(){}});
  assert.deepEqual(calls[1].body,{previous:defaults,next:{...defaults,gateOutputRetries:0}});
  $('gateDefault').onclick();
  assert.equal(retries.value,'3');
});

test('per-group gate editing saves only overrides, respects polls, and restores inherited values',async t=>{
  page(t);
  const scope='a'.repeat(12);
  const values={proactiveInterestThreshold:8,continuationInterestThreshold:5,directInterestThreshold:5,gateOutputRetries:3};
  const data={interest:{values,defaults:values,editable:true},archiveGroups:[{scope,label:'群 A'}]};
  const saved=[];
  const render=interestPanel({async act(action,body){
    saved.push([action,body]);
    data.interest.byGroup={[scope]:body.next};
    render(data);
  }});
  render(data);
  const selector=$('gateScope');
  selector.value=scope;
  selector.onchange();
  assert.equal($('gateRetries').hidden,true);
  assert.equal($('gateOutputRetries').disabled,true);
  const input=$('proactiveInterestThreshold'),note=$('attentionNote');
  input.value='4';input.oninput();
  note.value='讨论新番时积极参与';note.oninput();
  render(data);
  assert.equal(input.value,'4');
  assert.equal(selector.disabled,true);
  const next={proactiveInterestThreshold:4,attentionNote:note.value};
  await $('gateForm').onsubmit({preventDefault(){}});
  assert.deepEqual(saved[0],['interest-settings',{scope,previous:{},next}]);
  assert.equal($('gateSave').disabled,true);
  $('gateDefault').onclick();
  assert.equal(input.value,'8');
  assert.equal(note.value,'');
  await $('gateForm').onsubmit({preventDefault(){}});
  assert.deepEqual(saved[1],['interest-settings',{scope,previous:next,next:{}}]);
  render({...data,archiveGroups:[]});
  assert.equal(selector.value,'');
  assert.equal($('gateGroup').hidden,true);
});

function rebootPage(t, reload) {
  page(t);
  const dialog = $('restartPanel');
  Object.defineProperties(dialog, {
    showModal: {value: () => { dialog.open = true; }},
    close: {value: () => { dialog.open = false; }},
  });
  return restartPanel({exclusive: async fn => fn()}, reload);
}

test('manual restart confirms active work, submits once and waits for a different healthy instance', async t => {
  let reloads = 0;
  const render = rebootPage(t, () => ++reloads);
  const calls = [];
  const states = [null, 'old', 'new'];
  t.mock.method(globalThis, 'fetch', async (path,opts) => {
    calls.push(path);
    assert.equal(opts.headers['X-Pot'],'admin');
    if (path === '/api/restart') {
      assert.equal(opts.method,'POST');
      assert.equal(opts.body,'{}');
      assert.equal(opts.headers['Content-Type'],'application/json');
      return Response.json({restarting:true,instanceId:'old'},{status:202});
    }
    assert.equal(path,'/api/health');
    const instanceId=states.shift();
    if (!instanceId) throw new TypeError('offline');
    return Response.json({instanceId});
  });
  render({canRestart:true,drawings:{regular:{running:true,waiting:1}},background:[{}]});
  $('restart').onclick();
  assert.match($('restartWork').textContent,/绘图 2 项、后台任务 1 项/);
  $('restartCancel').onclick();
  assert.equal($('restartPanel').open,false);
  assert.equal(calls.length,0);
  $('restart').onclick();
  const work = $('restartConfirm').onclick();
  await $('restartConfirm').onclick();
  await tick();
  assert.deepEqual(calls,['/api/restart']);
  assert.ok($('restartConfirm').disabled);
  assert.ok($('restartCancel').disabled);
  for (let n=0;n<3;n++) {
    assert.equal(reloads,0);
    t.mock.timers.tick(400);
    await tick();
  }
  await work;
  assert.equal(reloads,1);
  assert.equal(calls.length,4);
});

test('unavailable restart and rejected requests keep the console usable',async t=>{
  const render=rebootPage(t,()=>assert.fail('no reload'));
  const request=t.mock.method(globalThis,'fetch',async()=>Response.json({error:'服务繁忙'},{status:503}));
  render({canRestart:false});
  $('restart').onclick();
  assert.ok($('restartConfirm').hidden);
  assert.match($('restartStatus').textContent,/正在切换/);
  await $('restartConfirm').onclick();
  assert.equal(request.mock.callCount(),0);
  $('restartCancel').onclick();
  render({canRestart:true});
  $('restart').onclick();
  await $('restartConfirm').onclick();
  assert.equal($('restartStatus').textContent,'服务繁忙');
  assert.equal($('restartCancel').disabled,false);
  assert.equal(request.mock.callCount(),1);
});

test('opening sessions requests member rows even if the compact poll already saw the current version',async t=>{
  page(t);
  const calls=[];
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    calls.push(options.headers);
    return Response.json({version:12});
  });
  const client=createClient(()=>{});
  await client.poll();
  assert.equal(calls[0]['X-Pot-View'],'compact');
  document.body.dataset.page='sessions';
  await client.poll();
  assert.equal(calls[1]['X-Pot-View'],undefined);
  assert.equal(calls[1]['X-Pot-Version'],undefined);
  await client.poll();
  assert.equal(calls[2]['X-Pot-Version'],'12');
});


test('archive search, older and latest pages, label refresh, stale results and read revocation',async t=>{
  page(t);
  const render=archivePanel(createLabels());
  const state={archiveRetentionDays:30,archiveGroups:[{key:'A',label:'群A'},{key:'B',label:'群B'}]};
  const requests=[];
  const slow=Promise.withResolvers();
  const response=text=>Response.json({items:[{at:1,id:'msg',text,media:[{kind:'audio',id:'opaque'}]}],before:17});
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    assert.equal(path,'/api/group-messages');
    const body=JSON.parse(options.body);
    requests.push({body,signal:options.signal});
    if(body.query==='slow')return slow.promise;
    if(body.query==='bad')return Response.json({error:'denied'},{status:400});
    return response(body.group+(body.before?' older':' latest')+'<b>test</b>');
  });
  const select=$('archiveGroup'),rows=$('archiveRows'),search=$('archiveQuery');
  render(state);
  assert.equal(requests.length,0);
  assert.match($('archiveRetention').textContent,/30 天/);
  $('archivePanel').open=true;
  await $('archivePanel').ontoggle();
  assert.equal($('groupProfilePath').textContent,'memory/groups/A/group.md');
  assert.match(rows.textContent,/A latest<b>test<\/b>音频/);
  assert.ok(!rows.querySelector('b'));
  search.value='关键字';
  search.oninput();
  $('archiveForm').onsubmit({preventDefault(){}});
  await tick();
  await $('archiveOlder').onclick();
  assert.deepEqual(requests.at(-1).body,{group:'A',query:'关键字',before:17});
  assert.equal($('archiveLatest').hidden,false);
  state.archiveGroups[0].label='新名称';
  render(state);
  assert.match(rows.textContent,/A older/);
  assert.equal(requests.length,3);
  await $('archiveLatest').onclick();
  assert.equal(requests.at(-1).body.before,undefined);
  assert.equal($('archiveLatest').hidden,true);
  search.value='slow';
  $('archiveForm').onsubmit({preventDefault(){}});
  const pending=requests.at(-1);
  select.value='B';select.onchange();
  assert.ok(pending.signal.aborted);
  slow.resolve(response('stale'));
  await tick();
  assert.match(rows.textContent,/B latest/);
  assert.doesNotMatch(rows.textContent,/stale/);
  search.value='bad';
  $('archiveForm').onsubmit({preventDefault(){}});
  await tick();
  assert.match($('archiveStatus').textContent,/无法读取/);
  render({archiveGroups:[]});
  assert.equal(rows.textContent,'');
  assert.equal($('archiveForm').hidden,true);
});

test('usage shows history prefix, voice declarations and measured token shares across periods',t=>{
  page(t);
  const render=usagePanel(createLabels());
  const meter=new UsageMeter();
  for(const voiceDeclared of [true,false])meter.record({
    target:{provider:'openai-codex',model:'fixture'},role:'main',task:'chat',durationMs:40,
    historyPrefix:{blocks:3,matched:2,settingsChanged:!voiceDeclared},voiceDeclared,
    usage:{input:20,cacheRead:70,cacheWrite:0,output:10,totalTokens:100,cacheReported:true},
  });
  meter.record({target:{provider:'openai-codex',model:'fixture'},role:'web',durationMs:1200,failed:true,
    attempt:1,failureCode:'RATE_LIMITED',retryDelayMs:2500,
    transport:{kind:'rate_limit',status:429,retryAfterMs:2000,retryable:true}});
  meter.record({target:{provider:'openai-codex',model:'fixture'},role:'web',durationMs:800,failed:false,
    attempt:2,retryCause:'RATE_LIMITED',usage:{input:10,cacheRead:0,output:2,totalTokens:12,cacheReported:true}});
  $('usage').open=true;
  render({usage:meter.snapshot()});
  assert.match($('usageEvents').textContent,/开头相同 2 \/ 3 段/);
  assert.match($('usageEvents').textContent,/指令或工具配置变化/);
  assert.match($('usageEvents').textContent,/已携带语音工具/);
  assert.ok(Array.from($('usageEvents').querySelectorAll('.error')).some(node=>/请求缺少语音工具/.test(node.textContent)));
  assert.match($('usageEvents').textContent,/失败，等待重试.*限流（RATE_LIMITED）.*HTTP 429.*2\.5 秒后重试/);
  assert.match($('usageEvents').textContent,/重试成功.*限流（RATE_LIMITED）.*第 2 次/);
  assert.match($('tokenLegend').textContent,/缓存读取 66%/);
  assert.match($('roleUsage').textContent,/本次运行内 · 限流 × 1/);
  assert.match($('roleUsage').textContent,/重试用量 12 · 非缓存输入 10/);
  assert.match($('roleUsage').textContent,/指令或工具变化 1 \/ 2/);
  assert.equal($('tokenBar').children.length,3);
  $('period').querySelector('[data-range="session"]').onclick();
  assert.equal($('periodLabel').textContent,'本次运行');
});

test('member table opens the correct profile and scopes preference corrections, revocation and deletion',async t=>{
  page(t);
  const actions=[];
  const render=memberPanel({act:async(name,body)=>{actions.push([name,body]);return true;}}, createLabels());
  const details={id:'U',key:'member',revision:2,name:'测试',pending:1,requested:[],
    facts:[{kind:'replyExplicit',topic:'篇幅',ref:'C01',basisLabel:'本人明确要求',text:'简短回复'}]};
  const data={official:true,phase:'online',identity:{id:'123'},personality:{available:true,accounts:[]},
    dialogues:[{key:'room',scope:'G',read:true,profiles:[details]}],
    members:{rows:[{id:'U',scope:'G',card:'<b>昵称</b>',role:'member',count:1,aliases:[]}]},
    profileRefresh:{hours:6,recentDays:7,mentionDailyRequests:8,editable:true}};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'/api/profile-read');
    assert.deepEqual(JSON.parse(options.body),{group:'room',key:'member'});
    return Response.json(details);
  });
  const dialog=$('memberPanel');
  Object.defineProperties(dialog,{
    showModal:{value:()=>{dialog.open=true;}},
    close:{value:()=>{dialog.open=false;dialog.onclose();}},
  });
  $('members').open=true;
  render(data);
  assert.equal($('memberTable').querySelector('b'),null);
  const [profile,grant]=Array.from($('memberTable').querySelectorAll('button'));
  await profile.onclick();
  assert.ok(dialog.open);
  assert.match($('memberPreferences').textContent,/本人明确要求篇幅简短回复/);
  const old=Object.getOwnPropertyDescriptor(globalThis,'prompt');
  Object.defineProperty(globalThis,'prompt',{configurable:true,value:label=>{
    assert.match(label,/48 字/);
    return '详细回复';
  }});
  t.after(()=>{if(old)Object.defineProperty(globalThis,'prompt',old);else delete globalThis.prompt;});
  $('facts').querySelector('button').onclick();
  await tick();
  $('facts').querySelectorAll('button')[1].onclick();
  await tick();
  await $('deleteProfile').onclick();
  assert.equal(dialog.open,false);
  await grant.onclick();
  const edit={group:'room',key:'member',ref:'C01',revision:2};
  assert.deepEqual(actions,[
    ['profile-edit',{...edit,text:'详细回复'}],['profile-edit',{...edit,text:undefined}],
    ['profile-delete',{group:'room',key:'member',revision:2}],
    ['personality-grant',{bot:'qq:123',group:'room',id:'U'}],
  ]);
});

test('tool panel changes providers globally and preserves group exclusions when a global switch is off',async t=>{
  page(t);
  const {toolPanel}=await import('../../bin/admin/web/tools.js');
  const calls=[];
  const render=toolPanel({act:async(name,body)=>{calls.push([name,body]);return true;}},createLabels());
  const state={toolSettings:{editable:true,version:'v1',names:['draw','reply_voice'],disabled:['draw'],
    providers:{reply_voice:''},choices:{reply_voice:['qwen3-tts','openai-compatible']},groups:{A:{deny:['draw']}}},
    dialogues:[{key:'A',name:'群聊 A'}]};
  render(state);
  const select=$('toolProviders').querySelector('select');
  select.value='openai-compatible';
  $('outboundReview').checked=true;
  $('toolForm').onchange({target:select});
  render(state);
  await $('toolForm').onsubmit({preventDefault(){}});
  assert.deepEqual(calls[0],['tool-settings',{version:'v1',disabled:['draw'],outboundReview:true,providers:{reply_voice:'openai-compatible'}}]);
  $('toolScope').value='A';
  $('toolScope').onchange();
  assert.equal($('outboundSettings').hidden,true);
  const boxes=$('toolChoices').querySelectorAll('input');
  assert.ok(boxes[0].disabled);
  assert.equal($('toolProviders').children.length,0);
  boxes[1].checked=false;
  $('toolForm').onchange({target:boxes[1]});
  await $('toolForm').onsubmit({preventDefault(){}});
  assert.deepEqual(calls[1],['tool-settings',{version:'v1',disabled:['draw','reply_voice'],group:'A'}]);
});

test('archive actions require confirmation and clear only the selected room, never the search query',async t=>{
  page(t);
  const actions=[];
  const render=archivePanel(createLabels(),{act:async(...args)=>{actions.push(args);return true;}});
  const state={archiveGroups:[{key:'A',label:'one'},{key:'B',label:'two'}],archiveRetentionDays:0,archiveEditable:true};
  render(state);
  $('archiveGroup').value='B';
  $('archiveQuery').value='filtered';
  t.mock.method(globalThis,'fetch',async()=>Response.json({items:[],through:77}));
  $('archivePanel').open=true;
  await $('archivePanel').ontoggle();
  const confirm=t.mock.method(globalThis,'confirm',()=>false);
  $('archiveDays').value='14';
  await $('archiveSettings').onsubmit({preventDefault(){}});
  await $('archiveClear').onclick();
  assert.deepEqual(actions,[]);
  confirm.mock.mockImplementation(()=>true);
  await $('archiveSettings').onsubmit({preventDefault(){}});
  await $('archiveClear').onclick();
  assert.deepEqual(actions.map(a=>a.slice(0,2)),[
    ['archive-retention',{previous:0,next:14,confirmed:true}],
    ['archive-clear',{group:'B',through:77,confirmed:true}],
  ]);
});

test('a tool save consumes its own state update without a conflict or a redundant poll render',async t=>{
  page(t);
  const {toolPanel}=await import('../../bin/admin/web/tools.js');
  const state={toolSettings:{editable:true,version:'v1',names:['draw'],disabled:[],choices:{},providers:{},groups:{}},dialogues:[]};
  const render=toolPanel({act:async()=>{
    state.toolSettings={...state.toolSettings,version:'v2',disabled:['draw']};
    render(state);
    assert.doesNotMatch($('toolNote').textContent,/其他页面/);
    return true;
  }},createLabels());
  render(state);
  const input=$('toolChoices').querySelector('input');
  input.checked=false;
  $('toolForm').onchange({target:input});
  await $('toolForm').onsubmit({preventDefault(){}});
  const saved=$('toolChoices').querySelector('input');
  render(state);
  assert.equal($('toolChoices').querySelector('input'),saved);
  assert.equal(saved.checked,false);
});

test('repeat review separates manual exclusions, profile suggestions and aliases from ordinary members',t=>{
  page(t);
  const render=memberPanel({act:async()=>assert.fail('read-only hint')},createLabels());
  const names=['alice','profile','alias','excluded'];
  const data={official:true,phase:'online',identity:{id:'123'},personality:{available:false,accounts:[]},
    dialogues:[{key:'room',scope:'G',read:true,profiles:[{id:'profile',key:'profile',revision:2,pending:0,botCandidate:true}]}],
    members:{rows:names.map(id=>({id,scope:'G',count:2,card:id,repeatExcluded:id==='excluded',
      aliases:id==='alias'?['历史机器人名']:[]}))}};
  $('members').open=true;
  render(data);
  const rows=()=>$('memberTable').querySelectorAll('tbody tr');
  assert.equal(rows().length,4);
  $('botCandidates').checked=true;
  $('botCandidates').onchange();
  assert.equal(rows().length,3);
  assert.match($('memberTable').textContent,/画像提示，待核实/);
  assert.match($('memberTable').textContent,/名称提示，待核实/);
  assert.match($('memberTable').textContent,/已手动排除/);
  assert.doesNotMatch($('memberTable').textContent,/alice/);
});

test('the restart dialog shows worker progress without reloading or treating a starting worker as ready',async t=>{
  let refreshed=0;
  const render=rebootPage(t,()=>++refreshed);
  const phases=['draining','saving','starting','ready'];
  t.mock.method(globalThis,'fetch',async path=>{
    if (path==='/api/restart')return Response.json({restarting:true,instanceId:'old'},{status:202});
    const phase=phases.shift();
    return Response.json({instanceId:phase==='ready'?'fresh':'old',runtime:{phase,events:[{text:'phase-'+phase}]}});
  });
  render({canRestart:true});
  $('restart').onclick();
  const work=$('restartConfirm').onclick();
  await tick();
  for (const phase of ['draining','saving','starting']) {
    t.mock.timers.tick(400);
    await tick();
    assert.equal($('restartStatus').textContent,'phase-'+phase);
    assert.equal(refreshed,0);
  }
  t.mock.timers.tick(400);
  await work;
  assert.equal(refreshed,1);
  assert.equal($('restartPanel').open,false);
});

test('a client reloads the entire active view when a worker recovers after a control-only response',async t=>{
  page(t);
  const incoming=[{instanceId:'a',version:3},{runtimeOnly:true,instanceId:'a',runtime:{phase:'backoff'}},
    {instanceId:'b',version:3}];
  const renders=[],requests=[];
  t.mock.method(globalThis,'fetch',async(path,opts)=>{
    requests.push(opts.headers['X-Pot-Version']);
    return Response.json(incoming.shift());
  });
  const client=createClient((data,init)=>renders.push([data.instanceId,!!init]));
  for(let i=0;i<3;i++)await client.poll();
  assert.deepEqual(requests,[undefined,'3',undefined]);
  assert.deepEqual(renders,[['a',true],['a',false],['b',true]]);
});

test('retained archive UI shows opaque keys only and requires explicit confirmation before clearing',async t=>{
  page(t);
  const actions=[];
  const render=archivePanel(createLabels(),{act:async(...args)=>{actions.push(args);return true;}});
  const group='a'.repeat(64);
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    assert.equal(path,'/api/archive-retained');
    assert.equal(options.method,'POST');
    assert.equal(options.headers['X-Pot'],'admin');
    return Response.json({entries:[{group,through:13,body:'private-fixture'}]});
  });
  render({archiveGroups:[],archiveRetentionDays:0,archiveEditable:true});
  await $('listRetained').onclick();
  const rows=$('retainedRows'),button=rows.querySelector('button');
  assert.ok(rows.textContent.includes(group));
  assert.doesNotMatch(rows.textContent,/private-fixture/);
  let confirmed=false;
  Object.defineProperty(globalThis,'confirm',{value:()=>confirmed,configurable:true});
  await button.onclick();
  assert.equal(actions.length,0);
  confirmed=true;
  await button.onclick();
  assert.deepEqual(actions[0].slice(0,2),['archive-clear-retained',{group,through:13,confirmed:true}]);
  assert.equal(rows.children.length,0);
});

test('the web client reloads the page only for a new control asset version',async t=>{
  page(t);
  let reloads=0,renders=0;
  Object.defineProperty(globalThis,'location',{value:{reload(){reloads++;}},configurable:true});
  const versions=['v1','v1','v2'];
  t.mock.method(globalThis,'fetch',async()=>Response.json({siteVersion:versions.shift(),version:1}));
  const client=createClient(()=>renders++);
  await client.poll();
  await client.refresh();
  assert.equal(reloads,0);
  await client.refresh();
  assert.equal(reloads,1);
  assert.equal(renders,2);
});

test('sticker upload validates size, handles read failures and gives slow uploads a separate deadline',async t=>{
  page(t);
  const original=Object.getOwnPropertyDescriptor(globalThis,'FileReader');
  let reading;
  globalThis.FileReader=class {
    readAsDataURL(file) { this.file=file;reading=this; }
  };
  t.after(()=>{
    if (original) Object.defineProperty(globalThis,'FileReader',original);
    else delete globalThis.FileReader;
  });
  const timeouts=[];
  t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return new AbortController().signal;});
  const requests=[];
  const state={archiveGroups:[],instanceId:'one',stickerRevision:1,version:123};
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    if(path==='/api/sticker-list')return Response.json({items:[],more:false});
    if(path==='/api/sticker-import')requests.push(JSON.parse(options.body));
    return Response.json(state);
  });
  const client=createClient(()=>{});
  await client.poll();
  const render=stickerPanel(client,createLabels());
  render(state,'stickers');
  const file=$('stickerFile'),form=$('stickerImport'),button=$('stickerUpload');
  const input={size:8*1024*1024+1};
  Object.defineProperty(file,'files',{value:[input]});
  let resets=0;
  form.reset=()=>resets++;
  const submit=()=>form.onsubmit({preventDefault(){}});
  $('stickerTags').value='  开心  ';
  await submit();
  assert.equal(reading,undefined);
  assert.match($('toast').textContent,/8 MiB/);
  input.size=3;
  const failed=submit();
  reading.onerror();
  await failed;
  assert.match($('toast').textContent,/无法读取/);
  assert.equal(button.disabled,false);
  const uploading=submit();
  assert.equal(button.disabled,true);
  const active=reading;
  await submit();
  assert.equal(active,reading);
  reading.result='data:image/png;base64,YWJj';
  reading.onload();
  await uploading;
  assert.equal(button.disabled,false);
  assert.deepEqual(requests,[{tags:'开心',data:'YWJj'}]);
  assert.equal(resets,1);
  assert.equal(timeouts[0],10000);
  assert.equal(timeouts.at(-1),70000);
  assert.equal($('stickerScope').value,'global');
  render(state,'overview');
});

test('retained sticker controls only clear a confirmed scope and drop the listing on navigation',async t=>{
  page(t);
  const entry={scope:'a'.repeat(64),count:3,token:'one-use'};
  const calls=[];
  t.mock.method(globalThis,'fetch',async path=>{
    if (path==='/api/sticker-retained') return Response.json({entries:[entry]});
    assert.equal(path,'/api/sticker-list');
    return Response.json({items:[],more:false});
  });
  const render=stickerPanel({async act(...args){calls.push(args);return true;}},createLabels());
  const state={archiveGroups:[],instanceId:'one'};
  render(state,'stickers');
  await $('stickerOffline').onclick();
  const rows=$('stickerOfflineRows');
  assert.match(rows.textContent,/3 张/);
  const button=rows.querySelector('button');
  let confirmed=false;
  Object.defineProperty(globalThis,'confirm',{value:()=>confirmed,configurable:true});
  await button.onclick();
  assert.deepEqual(calls,[]);
  confirmed=true;
  await button.onclick();
  assert.deepEqual(calls[0].slice(0,2),['sticker-clear-retained',{scope:entry.scope,token:entry.token,confirmed:true}]);
  assert.equal(rows.children.length,0);
  await $('stickerOffline').onclick();
  render(state,'overview');
  assert.equal(rows.children.length,0);
});

test('sticker tag drafts and page survive renamed groups, but revoked scopes and new runtimes clear them',async t=>{
  page(t);
  const key='b'.repeat(64),digest='d'.repeat(64);
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if (!url.endsWith('/sticker-list')) return new Response('preview');
    const {scope,offset}=JSON.parse(options.body);
    requests.push([scope,offset]);
    return Response.json({more:true,items:[{scope,digest,tags:'表情包',needsTags:true,enabled:1,
      favorite:0,uses:0,week:0,seen:1,format:'png',expires:Date.now()+10000}]});
  });
  const panel=stickerPanel({},createLabels());
  const render=(label,instanceId='one')=>panel({archiveGroups:label ? [{key,label}] : [],instanceId,stickerRevision:1},'stickers');
  render('原群名');
  await tick();
  const scope=$('stickerScope'),grid=$('stickerGrid');
  scope.value=key;
  await scope.onchange();
  $('stickerNext').onclick();
  await tick();
  const field=grid.querySelector('input');
  field.value='还没保存的标签🤦‍♂️';
  render('新群名');
  await tick();
  assert.deepEqual(requests,[['global',0],[key,0],[key,24]]);
  assert.match(scope.textContent,/新群名/);
  assert.equal(grid.querySelector('input'),field);
  assert.equal(field.value,'还没保存的标签🤦‍♂️');
  assert.match(grid.textContent,/待补标签/);
  render('');
  await tick();
  assert.deepEqual(requests.at(-1),['global',0]);
  assert.notEqual(grid.querySelector('input'),field);
  grid.querySelector('input').value='旧实例';
  render('','two');
  await tick();
  assert.equal(grid.querySelector('input').value,'表情包');
});

test('paused models show a local reason and leave the existing reply grant revocable',t=>{
  page(t);
  const actions=[],labels=createLabels();
  const render=connectionPanel({act:(...args)=>actions.push(args)},labels);
  const data={managed:true,official:true,phase:'online',modelReady:false,allowSend:false,sending:false,
    config:{mode:'forward',url:'ws://127.0.0.1:6700/',groups:[],friends:[]},qq:{appId:'123'},
    counts:{received:0,sent:0,replies:0},peers:[],observations:[],saved:{},
    dialogues:[{id:'G',kind:'group',read:true,requestedReply:true,reply:false,noticeOnly:true}],
    modelPauses:[{provider:'fixture',code:'RATE_LIMITED',retryAt:Date.now()+30000}]};
  labels.refresh(data.dialogues);
  render(data,true);
  assert.match($('liveHint').textContent,/fixture.*限流.*按需再试/);
  assert.match($('dialogues').textContent,/每分钟最多一次/);
  const reply=$('dialogues').querySelectorAll('button')[1];
  assert.equal(reply.disabled,false);
  reply.onclick();
  assert.deepEqual(actions[0].slice(0,2),['qq-mode',{appId:'123',kind:'group',id:'G',read:true,reply:false}]);
  render({...data,modelRecovering:true},false);
  assert.match($('liveHint').textContent,/自动恢复/);
  render({...data,modelReady:true,allowSend:true,modelPauses:[]},false);
  assert.doesNotMatch($('liveHint').textContent,/限流|自动恢复/);
});

test('Pi assignment frame directly edits an inherited model, reports pending edits and locks while saving',async t=>{
  const {runInNewContext}=await import('node:vm');
  page(t,readFileSync(new URL('../../bin/bridge/web/index.html',import.meta.url),'utf8'));
  window.Element.prototype.scrollIntoView??=()=>{};
  const origin='http://127.0.0.1:8787',messages=[],calls=[];
  const parent={postMessage(message,target){assert.equal(target,origin);messages.push(message);}};
  let receive;
  const frame={parent,addEventListener(name,handler){if(name==='message')receive=handler;}};
  const routes={roles:['main','interest','mention'],agents:{},inheritFrom:{mention:'interest'},
    defaultModel:{provider:'local',model:'a'},providers:[{id:'local',name:'Local',
      models:['a','b'].map(id=>({id,levels:['low','high'],defaultLevel:'low'}))}]};
  const pending=Promise.withResolvers();
  const fetch=async(path,options)=>{
    calls.push([path,JSON.parse(options.body)]);
    if(path==='/agents')return Response.json(routes);
    if(path==='/agents/save')return pending.promise;
    throw Error('unexpected request');
  };
  runInNewContext(readFileSync(new URL('../../bin/bridge/web/auth.js',import.meta.url),'utf8'),
    {window:frame,document,fetch,AbortSignal,structuredClone,confirm:()=>true});
  const data={type:'pi-open',ticket:'fixture',current:{},view:'agents',role:'interest'};
  await receive({origin,source:{},data});
  assert.equal(calls.length,0);
  await receive({origin,source:parent,data});
  assert.equal($('agents').hidden,false);
  assert.equal(document.querySelector('nav').hidden,true);
  assert.equal($('agentApply').disabled,true);
  const pick=$('model-interest');
  assert.ok(pick,$('agentNote').textContent);
  pick.value='b';
  pick.onchange();
  assert.equal($('provider-interest').value,'local');
  assert.match($('model-mention').textContent,/local \/ b/);
  assert.deepEqual(messages,['pi-ready','pi-dirty']);
  const applying=$('agentApply').onclick();
  assert.equal($('agents').inert,true);
  assert.deepEqual(calls,[['/agents',{}],['/agents/save',{agents:{interest:{provider:'local',model:'b'}}}]]);
  pending.resolve(Response.json({ok:true}));
  await applying;
  assert.equal(messages.at(-1),'pi-apply');
});
