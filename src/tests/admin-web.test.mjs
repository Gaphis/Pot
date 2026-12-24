import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as tick} from 'node:timers/promises';
import {Controller} from '../../bin/admin/controller.js';
import {loadConfig} from '../../bin/harness/config.js';
import {directRouter} from './role-fixtures.mjs';
import {createRequire} from 'node:module';
import {connectionPanel} from '../../bin/admin/web/connection.js';
import {drawingPanel} from '../../bin/admin/web/drawings.js';
import {createLabels, $} from '../../bin/admin/web/dom.js';
import {createClient} from '../../bin/admin/web/client.js';
import {messagePanel} from '../../bin/admin/web/messages.js';
import {piLogin} from '../../bin/admin/web/pi-login.js';
import {showScheduledTasks} from '../../bin/admin/web/schedules.js';

const {createWindow}=createRequire(new URL('../../bin/package.json',import.meta.url))('@mixmark-io/domino');
const html=readFileSync(new URL('../../bin/admin/web/index.html',import.meta.url),'utf8');

// Exercise the shipped UI and markup with the existing offline DOM parser.
// Only polyfill browser primitives that the parser does not implement.
function page(t) {
  const win=createWindow(html,'http://127.0.0.1:8787/');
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
  proto.append ??= function(...nodes){for(const node of nodes)this.appendChild(node);};
  proto.replaceChildren ??= function(...nodes){this.textContent='';this.append(...nodes);};
  for(const list of [$('modes').children,$('period').children,document.querySelectorAll('button')]){
    const listProto=Object.getPrototypeOf(list);
    listProto[Symbol.iterator] ??= Array.prototype[Symbol.iterator];
  }
  t.mock.timers.enable({apis:['setTimeout']});
}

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
  render({entries:{live},aggregation:{windowMs:3000,maxBatch:25,maxWaitMs:15000},background:[]});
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
