import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller } from '../../bin/admin/controller.js';
import { ImageCache } from '../../bin/admin/images.js';
import { loadConfig } from '../../bin/harness/config.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { QQGateway, translate } from '../../bin/plugin/qq/gateway.js';
import { gate } from './role-fixtures.mjs';

const config = loadConfig(new URL('../../config/harness.json', import.meta.url));
const groupId = 'qq:123:group:G1';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const image = id => ({attachments:[{id,kind:'image/png'}]});
const post = (id, userId, text = '早上好 🌞', extra = {}) => ({groupId,id,userId,text,...extra});

function setup(t, ports = {}) {
  const calls = [], sent = [];
  const models = new ModelRouter(config, 'deepseek', {deepseek:{
    async complete(r) { calls.push(r); return gate(false, '普通闲聊'); },
  }});
  const host = new Harness(config,{models,output:{async send(r) { sent.push(r); }}, ...ports});
  t.after(() => host.stop());
  return {host,calls,sent,models};
}

test('two adjacent QQ members trigger one passive repeat immediately, without inference', async t => {
  const {host,calls,sent} = setup(t);
  host.receive(post('1','a'));
  assert.equal(host.receive(post('1','b')).status,'duplicate');
  assert.equal(host.receive(post('2','b')).status,'queued');
  await host.scheduler.idle();
  assert.deepEqual(sent,[{groupId,sourceIds:['1','2'],replyToId:'2',repeat:true,
    segments:[{type:'text',text:'早上好 🌞'}]}]);
  host.receive(post('3','b'));
  host.receive(post('4','c'));
  await host.flush();
  assert.equal(calls.length,0);
  assert.equal(sent.length,1);
  assert.equal(host.messages.get(groupId,'4').userId,'c');
  assert.equal(host.gateHistories.get(groupId).stats().retained,4);
});

test('only repeated triggers leave the model batch, a new run can start after other text', async t => {
  const {host,calls,sent} = setup(t);
  host.receive(post('1','a','other'));
  host.receive(post('2','a'));
  host.receive(post('3','b'));
  await host.flush();
  assert.deepEqual(JSON.parse(calls[0].content).triggerIds,['1']);
  host.receive(post('4','c','different'));
  host.receive(post('5','b'));
  host.receive(post('6','a'));
  await host.flush();
  assert.deepEqual(sent.map(r => r.replyToId),['3','6']);
});

test('one sender cannot start a repeat, earlier text copies are covered when another member joins', async t => {
  const {host,calls,sent} = setup(t);
  host.receive(post('1','a'));
  host.receive(post('2','a'));
  await host.scheduler.idle();
  assert.equal(sent.length,0);
  host.receive(post('3','b'));
  await host.flush();
  assert.deepEqual(sent.map(r=>r.sourceIds),[['2','3']]);
  assert.equal(calls.length,0);
});

test('adjacency spans quiet windows and is isolated by group and account', async t => {
  const {host,calls,sent} = setup(t);
  host.receive(post('1','a'));
  await host.flush();
  host.receive(post('2','a'));
  host.receive(post('3','b',undefined,{groupId:'qq:123:group:G2'}));
  host.receive(post('4','b',undefined,{groupId:'qq:456:group:G1'}));
  await host.flush();
  assert.equal(sent.length,0);
  const before = calls.length;
  host.receive(post('5','b'));
  await host.flush();
  assert.deepEqual(sent[0].sourceIds,['2','5']);
  assert.equal(calls.length,before);
});

test('commands, mentions, quotes, self events, private messages and attachments break the run', async t => {
  const {host,sent} = setup(t);
  let i=0;
  for (const extra of [{isSelf:true},{mentionedBot:true},{explicit:true},{replyToId:'abc'},
    {text:'/help'},{text:'/draw auth fixture'},{unresolvedQuote:true},{clipped:true},
    {attachments:[{id:'x',kind:'video/mp4'}]},{embedded:[{path:'1',kind:'forward',text:'item'}]}]) {
    host.receive(post(String(++i),'a'));
    host.receive(post(String(++i),'b',undefined,extra));
    host.receive(post(String(++i),'c'));
    await host.flush();
    host.cancelGroups(() => true);
  }
  for (const user of ['a','b']) host.receive(post(String(++i),user,undefined,{groupId:'qq:123:friend:U'}));
  await host.flush();
  assert.equal(sent.filter(r=>r.repeat).length,0);
});

test('read-only monitoring, cancellation and permission changes cannot trigger a repeat', async t => {
  let readOnly=true;
  const {host,sent} = setup(t,{gateOnly:()=>readOnly?'read-only':undefined});
  host.receive(post('1','a'));
  host.receive(post('2','b'));
  await host.flush();
  readOnly=false;
  host.receive(post('3','b'));
  await host.flush();
  host.cancelGroups(g=>g===groupId);
  host.receive(post('4','a'));
  await host.flush();
  host.receive(post('5','b'));
  readOnly=true;
  await host.flush();
  assert.equal(sent.length,0);
});

test('images require the same bytes and caption, never a matching label or URL', async t => {
  const {host,sent} = setup(t,{repeatImage:async m => m.id==='1'?gif:png});
  host.receive(post('1','a','photo',image('same-id')));
  host.receive(post('2','b','photo',image('same-id')));
  await host.flush();
  assert.equal(sent.length,0);
  host.receive(post('3','a','caption',image('other-id')));
  await host.flush();
  assert.equal(sent.length,0);
  host.receive(post('4','b','caption',image('new-id')));
  await host.flush();
  assert.deepEqual(sent[0].segments,[{type:'text',text:'caption'},{type:'image',data:png}]);
});

test('failed original reads and non-replayable QQ elements do not produce placeholder replies', async t => {
  const {host,sent} = setup(t,{repeatImage:async () => {throw Error('expired');}});
  host.receive(post('1','a','',image('a')));
  host.receive(post('2','b','',image('b')));
  let id=2;
  for (const extra of [{mentions:[{member_openid:'U'}]},{content:'[<face,id=78/>]'},
    {content:'https://example.org/?rkey=fixture'},{message_type:103},{message_type:3}]) {
    for (const who of ['a','b']) {
      const event=translate('123','GROUP_MESSAGE_CREATE',{id:String(++id),group_openid:'G1',
        content:'hi',timestamp:new Date().toISOString(),author:{member_openid:who},...extra});
      host.receive(event.message);
    }
  }
  await host.flush();
  assert.equal(sent.length,0);
});

test('QQ controller repeats the original sticker despite different CDN tokens, without vision or text inference', async t => {
  const dir=mkdtempSync(join(tmpdir(),'pot-repeat-'));
  const {models,calls}=setup(t);
  const sent=[],downloads=[];
  const cache=new ImageCache(join(dir,'images'),config.imageCache,models,async source=>{
    downloads.push(source.id);
    return gif;
  });
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks; hooks.online('test');});
  t.mock.method(QQGateway.prototype,'send',async r=>{sent.push(r);return {id:'delivered'};});
  const panel=new Controller(config,join(dir,'admin.local.json'),models,true,'ws://127.0.0.1:6700',false,cache);
  t.after(async()=>{await panel.disconnect();cache.close();rmSync(dir,{recursive:true,force:true});});
  await panel.action('qq-connect',{appId:'123',appSecret:'local-test-only'});
  await panel.action('qq-access',{groups:['G1'],friends:[],gateGroups:[]});
  await panel.action('send-mode',{enabled:true});
  for(const user of ['A','B','C']) {
    const event=translate('123','GROUP_MESSAGE_CREATE',{id:user,timestamp:new Date().toISOString(),
      author:{member_openid:user},group_openid:'G1',content:'<faceType=6,faceId="0",ext="e30=">',
      attachments:[{content_type:'image/gif',url:'https://multimedia.nt.qq.com.cn/download?rkey='+user}]});
    hooks.receive(event.peer,event.message,event.images,event.sender);
  }
  await panel.live.flush();
  assert.deepEqual(downloads,['A.0','B.0','C.0']);
  assert.equal(calls.length,0);
  assert.equal(sent.length,1);
  assert.equal(sent[0].replyToId,'B');
  assert.deepEqual(sent[0].segments,[{type:'image',data:gif}]);
  assert.doesNotMatch(JSON.stringify(panel.snapshot()),/rkey=/);
  assert.equal(panel.snapshot().entries.live.some(item=>item.label?.includes('自动复读')),true);
});
