import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelFor, messageSchema } from '../../bin/shared/channel.js';
import { snapshotTurn } from '../../bin/harness/chat/turn-snapshot.js';

test('routed channel metadata never grants a private chat group permissions',()=>{
  const input={groupId:'qq:123:friend:alice',id:'one',userId:'alice',text:'hello'};
  assert.equal(messageSchema.safeParse({...input,scopeKind:'group'}).success,false);
  assert.equal(messageSchema.safeParse({...input,scopeKind:'private'}).success,true);
  assert.equal(channelFor(input.groupId).repeat,false);
  assert.equal(channelFor('ob11:1:private:2').voice,false);
  assert.equal(channelFor('ob11:1:group:2').scopeKind,'group');
  assert.equal(channelFor('qq:123:group:x:other').scopeKind,'unknown');
  assert.equal(channelFor('qq:123:group:x').passiveWindowMs,300000);
  assert.equal(channelFor('anything').passiveWindowMs,undefined);
  assert.equal(channelFor('qq:malformed').maskSender,true);
});

test('selected membership stays fixed while original messages can receive a cached caption',()=>{
  const message=messageSchema.parse({groupId:'qq:123:group:demo',id:'one',userId:'alice',text:'hello',
    attachments:[{id:'a',kind:'image'}]});
  const context={triggers:[message],kind:'batch',recent:[]};
  const source={message,assets:[...message.attachments]};
  const turn=snapshotTurn(context,{reply:true},['ref'],[source]);
  source.assets.length=0;
  context.triggers.length=0;
  assert.equal(turn.context.triggers[0],message);
  assert.throws(()=>turn.context.triggers.pop(),TypeError);
  assert.throws(()=>{turn.decision.reply=false;},TypeError);
  message.attachments[0].description='caption';
  assert.equal(turn.sources[0].assets[0].description,'caption');
});
