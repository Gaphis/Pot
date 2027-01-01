import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Harness} from '../../bin/harness/harness.js';
import {UsageMeter} from '../../bin/harness/usage.js';
import {loadConfig} from '../../bin/harness/config.js';
import {messageOrigin} from '../../bin/harness/turn.js';
import {imageType} from '../../bin/shared/media.js';
import {encodeContent} from '../../bin/plugin/qq/codec/outgoing.js';
import {QQGateway} from '../../bin/plugin/qq/gateway.js';
import {OneBot} from '../../bin/plugin/onebot11/index.js';
import {directRouter} from './role-fixtures.mjs';

const groupId='qq:1:group:room';
const message={groupId,userId:'alice',id:'request',text:'/usage'};
function setup(t,output) {
  const dir=mkdtempSync(join(tmpdir(),'pot-usage-command-'));
  const meter=new UsageMeter(join(dir,'usage.json'));
  const cfg=loadConfig(new URL('../../config/harness.json',import.meta.url));
  const models=directRouter({...cfg,tools:{...cfg.tools,outboundReview:true}});
  const calls=[],sent=[];
  models.onUsage(e=>calls.push(e));
  for (const id of [groupId,'qq:1:group:other']) {
    meter.record({origin:messageOrigin([{...message,groupId:id}],'direct'),role:'main',
      target:{provider:'provider',model:'private-model'},usage:{input:id===groupId?13:800,output:2},
      durationMs:9,failed:false});
  }
  let allowed=true;
  const host=new Harness({...cfg,tools:{...cfg.tools,outboundReview:true}},{
    models,groupUsage:group=>meter.groupUsage(group),canReply:()=>allowed,
    output:{...output,async send(reply){sent.push(reply);return {id:'posted'};}},
  });
  t.after(async()=>{await host.stop();await meter.close();rmSync(dir,{recursive:true,force:true});});
  return {host,calls,sent,revoke:()=>{allowed=false;}};
}

test('group usage selects a trusted Markdown card without uploading media or asking a model',async t=>{
  const {host,calls,sent}=setup(t,{supports:QQGateway.prototype.supports});
  assert.equal(host.receive(message).status,'queued');
  assert.equal(host.receive(message).status,'duplicate');
  await host.flush();
  assert.equal(sent.length,1);
  assert.equal(sent[0].segments[0].type,'card');
  const {body}=await encodeContent(sent[0],{check(){},member:()=>assert.fail(),upload:()=>assert.fail()});
  assert.equal(body.msg_type,2);
  assert.match(body.markdown.content,/# 本群用量统计.*15 Token/s);
  assert.doesNotMatch(body.markdown.content,/802|private-model|alice|room/);
  assert.equal(host.messages.get(groupId,message.id),undefined);
  assert.deepEqual(calls,[]);
  assert.equal(host.receive({...message,id:'echo',isSelf:true}).status,'self');
  await host.flush();
  assert.equal(sent.length,1);
});

test('image-capable clients get a PNG and text-only clients get the same local summary',async t=>{
  const gateway=new QQGateway({appId:'1',appSecret:'fixture'},{markdownCards:()=>false});
  for (const supports of [OneBot.prototype.supports,gateway.supports.bind(gateway),undefined]) {
    const {host,sent,calls}=setup(t,{supports});
    host.receive(message);
    await host.flush();
    const segment=sent[0].segments[0];
    if (supports) {
      assert.equal(segment.type,'image');
      assert.equal(imageType(segment.data),'image/png');
    } else {
      assert.equal(segment.type,'text');
      assert.match(segment.text,/累计 · 15 Token/);
    }
    assert.deepEqual(calls,[]);
  }
});

test('an unreadable local ledger returns a text notice and does not reach a model',async t=>{
  const {host,sent,calls}=setup(t,{supports:()=>true});
  host.ports.groupUsage=()=>{throw Error('private storage failure');};
  host.receive(message);
  await host.flush();
  assert.deepEqual(sent[0].segments,[{type:'text',text:'当前用量存储异常，请稍后再试。'}]);
  assert.deepEqual(calls,[]);
});

test('denied and self-originated commands never deliver or fall through to ordinary chat',async t=>{
  const {host,sent,calls,revoke}=setup(t,{supports:()=>true});
  host.receive({...message,id:'self',isSelf:true});
  host.receive(message);
  revoke();
  await host.flush();
  assert.deepEqual(sent,[]);
  assert.deepEqual(calls,[]);
});
