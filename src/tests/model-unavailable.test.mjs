import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeError } from '../../bin/shared/errors.js';
import { loadConfig } from '../../bin/harness/config.js';
import { Harness } from '../../bin/harness/harness.js';
import { createMainTools } from '../../bin/harness/main-tools.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { z } from '../../bin/node_modules/zod/index.js';

const config={...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0};
const group='qq:1:group:G';
const message=(id,extra={})=>({id,groupId:group,userId:'member',text:'fixture '+id,attachments:[],...extra});
const unavailable=()=>new BridgeError('BRIDGE_EXIT','private bridge detail');
const idOf=data=>data.triggerIds?.at(-1) ?? data.triggers?.at(-1)?.id;

function fixture(respond,extra={}){
  const notices=[],sent=[],tasks=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(request){
    const data=JSON.parse(request.content);
    return respond(request.role,idOf(data),data);
  }}});
  const host=new Harness(config,{models,onTask:task=>tasks.push(task),
    notifyModelUnavailable:async m=>{notices.push(m.id);if(extra.noticeFails)throw Error('hint failed');},
    output:{async send(reply){sent.push(reply);if(extra.sendFails)throw unavailable();}},
    ...extra.ports,
  });
  return {host,notices,sent,tasks};
}

test('Gate reports model unavailability only for private chat and a real group mention',async()=>{
  const {host,notices,tasks}=fixture(()=>{throw unavailable();},{noticeFails:true,
    ports:{gateOnly:id=>id.endsWith(':read')?'只读':undefined}});
  for(const input of [
    message('ordinary'),
    message('mention',{mentionedBot:true}),
    message('private',{groupId:'qq:1:friend:F',explicit:true,unresolvedQuote:true}),
    message('embedded-private',{groupId:'embedded-room',explicit:true}),
    message('readonly',{groupId:'qq:1:group:read',mentionedBot:true}),
  ]){host.receive(input);await host.flush();}
  assert.deepEqual(notices,['mention','private','embedded-private']);
  assert.deepEqual(tasks.filter(t=>t.state==='failed').map(t=>t.error),
    ['BRIDGE_EXIT','BRIDGE_EXIT','BRIDGE_EXIT','BRIDGE_EXIT','BRIDGE_EXIT']);
  assert.deepEqual(host.mainHistories.size,0);
});

test('Main reports unavailable only after an accepted addressed request',async()=>{
  const {host,notices,sent,tasks}=fixture((role,id)=>{
    if(role==='interest')return {text:JSON.stringify({reply:true,needRag:false,
      reason:id==='request'?'直接请求':id==='mention'?'被点名':'感兴趣',interestScore:9})};
    throw unavailable();
  });
  for(const input of [message('ordinary'),message('request'),message('mention',{mentionedBot:true}),
    message('private',{groupId:'qq:1:friend:F',explicit:true})]){host.receive(input);await host.flush();}
  assert.deepEqual(notices,['request','mention','private']);
  assert.deepEqual(sent,[]);
  assert.equal(tasks.filter(t=>t.state==='failed'&&t.error==='BRIDGE_EXIT').length,4);
});

test('intentional silence, tool effects and uncertain sends never trigger an availability hint',async()=>{
  const tools=createMainTools(),effects=[];
  tools.register({name:'broken_effect',description:'fixture',schema:z.strictObject({}),execute:()=>{
    effects.push('tool');throw unavailable();
  }});
  const {host,notices,sent,tasks}=fixture((role,id)=>{
    if(role==='interest')return {text:JSON.stringify({reply:true,needRag:false,
      reason:id==='silent'?'感兴趣':'直接请求',interestScore:9})};
    if(id==='silent')return {text:'{"silent":true}'};
    if(id==='tool')return {text:'',toolCall:{name:'broken_effect',arguments:{}}};
    return {text:'{"text":"send once"}'};
  },{sendFails:true,ports:{tools}});
  for(const id of ['silent','tool','send']){host.receive(message(id,{mentionedBot:id!=='silent'}));await host.flush();}
  assert.deepEqual(notices,[]);
  assert.deepEqual(effects,['tool']);
  assert.equal(sent.length,1);
  assert.deepEqual(tasks.filter(t=>t.state==='failed').map(t=>t.error),['BRIDGE_EXIT','BRIDGE_EXIT']);
});
