import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decode, encode, settings } from '../../bin/plugin/onebot11/codec.js';
import { OneBot } from '../../bin/plugin/onebot11/index.js';
import { EventEmitter } from 'node:events';
import { InMemoryMessages } from '../../bin/harness/services.js';
import { sharedText,userText } from '../../bin/shared/content.js';
import { cardSummaries } from '../../bin/harness/chat/card-summaries.js';
import { prepareReply } from '../../bin/harness/chat/capabilities.js';
import { mainTools } from '../../bin/harness/main-tools.js';
import { toolPolicy } from '../../bin/harness/tool-policy.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { WebSocketServer } = createRequire(root + 'bin/package.json')('ws');
const config = { url: 'ws://127.0.0.1:6700/', selfId: '900', friends: ['5'], groups: ['3'] };
const text = value => ({ type: 'text', data: { text: value } });
const at = qq => ({ type: 'at', data: { qq } });
const group = (message, fields = {}) => ({
  time: 123456, self_id: 900, post_type: 'message', message_type: 'group',
  group_id: 3, user_id: 5, message_id: -6, message, ...fields,
});

test('only selected accounts, groups and direct friends can reach the host', () => {
  assert.equal(settings.safeParse({ ...config, groups: [], friends: [] }).success, false);
  for (const url of ['ws://example.com', 'wss://example.com?access_token=x', 'http://localhost']) {
    assert.equal(settings.safeParse({ ...config, url }).success, false);
  }
  for (const fields of [
    { post_type: 'notice' }, { post_type: 'message_sent' }, { group_id: 4 },
    { self_id: 9 }, { sub_type: 'anonymous' }, { user_id: 1, message_type: 'private', sub_type: 'friend' },
    { message_type: 'private', sub_type: 'group' },
  ]) assert.equal(decode(config, group([text('no')], fields)), undefined);
  const msg = decode(config, group('hello', { message_type: 'private', sub_type: 'friend' }));
  assert.equal(msg.groupId, 'ob11:900:private:5');
  assert.equal(msg.explicit, true);
  assert.equal(decode(config, group('echo', { user_id: 900 })).isSelf, true);
  const diagnostics=[];
  assert.equal(decode(config, group('[CQ:at,qq=900]test'),undefined,{diagnostic:code=>diagnostics.push(code)}), undefined);
  assert.deepEqual(diagnostics,['CQ_STRING']);
});

test('structured mentions, replies, opaque attachments and text-only output', () => {
  const images=[],audio=[],sender={};
  const m = decode(config, group([at('900'), text('hi'), { type: 'reply', data: { id: '22' } },
    { type: 'image', data: { url: 'https://gchat.qpic.cn/image',size:12 } },
    { type: 'record', data: { url: 'https://multimedia.nt.qq.com.cn/audio',file_size:34 } },
    { type: 'image', data: { url: 'file:///tmp/private' } }],
    {sender:{nickname:'昵称',card:'群名片',role:'admin'}}),undefined,{images,audio,sender});
  assert.equal(m.groupId, 'ob11:900:group:3');
  assert.equal(m.mentionedBot, true);
  assert.equal(m.timestamp, 123456000);
  assert.equal(m.replyToId, '22');
  assert.deepEqual(m.attachments, [{id:'-6.3',kind:'image'},{id:'-6.4',kind:'record'},{id:'-6.5',kind:'image'}]);
  assert.equal(m.senderName,'群名片');
  assert.deepEqual(images,[{id:'-6.3',url:'https://gchat.qpic.cn/image',size:12}]);
  assert.deepEqual(audio,[{id:'-6.4',url:'https://multimedia.nt.qq.com.cn/audio',size:34}]);
  assert.deepEqual(sender,{username:'昵称',card:'群名片',role:'admin'});
  assert.doesNotMatch(JSON.stringify(m), /qpic|multimedia|private-media-url/);
  const other=decode(config,group([at(8),text('你怎么看')],{sender:{nickname:'昵称',card:'群名片'}}));
  assert.equal(other.text,'〔@群成员〕你怎么看');
  assert.equal(other.mentionTarget,true);
  assert.equal(other.senderName,'群名片');
  const context={kind:'direct',triggers:[other]};
  prepareReply({context,last:other,access:new Map()}, {}, {current:()=>[]}, {});
  assert.deepEqual(context.mentionOptions,[{source:0,mentioned:true}]);
  assert.equal(mainTools.resolve(context,toolPolicy.parse({}),'model').has('reply_mention'),true);
  const sticker=mainTools.resolve({...context,stickerEnabled:true},toolPolicy.parse({}),'model');
  assert.ok(sticker.bind({name:'reply_sticker',arguments:{mood:'开心',additionalMoods:['无语']}}));
  const all=decode(config, group([at('all'), at(5), text('@900')]));
  assert.equal(all.mentionedBot,false);
  assert.equal(all.mentionTarget,undefined);
  assert.equal(all.text,'〔@全体成员〕〔@群成员〕@900');
  const reply = { groupId: m.groupId, replyToId: m.id, segments: [{ type: 'text', text: '[CQ:at,qq=all]' }] };
  assert.deepEqual(encode(config, reply), {
    action: 'send_group_msg',
    params: { group_id: 3, message: [{ type: 'reply', data: { id: '-6' } }, text('[CQ:at,qq=all]')] },
  });
  assert.throws(() => encode(config, { ...reply, groupId: 'ob11:900:group:4' }));
  assert.throws(() => encode(config, { ...reply, segments: [{ type: 'asset' }] }));
  const data=Buffer.from('89504e470d0a1a0a00000000','hex');
  const drawing=encode(config,{...reply,segments:[{type:'image',data}]});
  assert.deepEqual(drawing.params.message.map(r=>r.type),['reply','image']);
  assert.equal(drawing.params.message[1].data.file,'base64://'+data.toString('base64'));
});

test('JSON cards, mface and outbound multi-media preserve structured semantics',()=>{
  const card=JSON.stringify({ark_type:'video_share',fields:{desc:'视频分享'},meta:{detail_1:{
    qqdocurl:'https://www.bilibili.com/video/BV1abcdefghi?share_source=copy_web',
  }}});
  const message=decode(config,group([{type:'json',data:{data:card}},{type:'mface',data:{}}]));
  assert.equal(userText(message),'');
  assert.equal(sharedText(message),'https://www.bilibili.com/video/BV1abcdefghi');
  assert.equal(message.attachments[0].kind,'sticker');
  assert.equal(cardSummaries([message],1000).length,1);
  const base={groupId:'ob11:900:group:3',replyToId:'-6'};
  const one=Buffer.from('one'),two=Buffer.from('two');
  const multi=encode(config,{...base,segments:[
    {type:'text',text:'一起看'},
    {type:'image',data:one,sticker:{digest:'a'.repeat(64),description:'开心'}},
    {type:'image',data:two},
  ]});
  assert.deepEqual(multi.params.message.map(row=>row.type),['reply','text','image','image']);
  assert.equal(multi.params.message[2].data.subType,1);
  assert.equal(multi.params.message[2].data.summary,'[动画表情]');
  const mention=encode(config,{...base,segments:[{type:'mention',target:'mentioned'},{type:'text',text:' 收到'}]},
    {sender:'5',mentioned:'8'});
  assert.deepEqual(mention.params.message.slice(1),[{type:'at',data:{qq:'8'}},text(' 收到')]);
  const voice=encode(config,{...base,segments:[{type:'voice',data:Buffer.from('silk'),transcript:'测试'}]});
  assert.deepEqual(voice.params.message.map(row=>row.type),['reply','record']);
});

test('independent OneBot deliveries match out-of-order echoes and fail pending sends on close',async()=>{
  const frames=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(line){frames.push(JSON.parse(line));}});
  const bot=OneBot.attach({...config,groups:['3','4','6']},socket,()=>assert.fail('not inbound'));
  const send=id=>bot.send({groupId:'ob11:900:group:'+id,replyToId:'m',segments:[{type:'text',text:'hello'}]},
    new AbortController().signal);
  const a=send(3), b=send(4), c=send(6);
  socket.emit('message',JSON.stringify({echo:frames[1].echo,status:'ok',retcode:0,data:{message_id:-88}}));
  assert.deepEqual(await b,{id:'-88'});
  const failed=Promise.all([a,c].map(p=>assert.rejects(p,{code:'ONEBOT_DISCONNECTED'})));
  socket.emit('close');
  await failed;
});

test('scoped mentions resolve only from the replied event and explicit reply rejection retries without quote once',async()=>{
  const frames=[],received=[],diagnostics=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(line){frames.push(JSON.parse(line));}});
  const bot=OneBot.attach(config,socket,m=>received.push(m),undefined,undefined,code=>diagnostics.push(code));
  socket.emit('message',JSON.stringify(group([at(8),text('提醒一下')],{message_id:-10})));
  socket.emit('message',JSON.stringify(group('[CQ:at,qq=8]one',{message_id:-11})));
  socket.emit('message',JSON.stringify(group('[CQ:at,qq=8]two',{message_id:-12})));
  socket.emit('message',JSON.stringify(group([at(999),text('replay')],{message_id:-10,user_id:6})));
  assert.equal(received[0].mentionTarget,true);
  assert.deepEqual(diagnostics,['CQ_STRING']);
  let checks=0;
  const sent=bot.send({groupId:'ob11:900:group:3',replyToId:'-10',sourceIds:['-10'],
    segments:[{type:'mention',target:'mentioned'},{type:'text',text:' 好的'}]},AbortSignal.timeout(1000),()=>checks++);
  assert.equal(frames[0].params.message[1].data.qq,'8');
  socket.emit('message',JSON.stringify({echo:frames[0].echo,status:'failed',retcode:100,
    wording:'reply message not found'}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(frames[1].params.message.map(row=>row.type),['at','text']);
  socket.emit('message',JSON.stringify({echo:frames[1].echo,status:'ok',retcode:0,data:{message_id:-20}}));
  assert.deepEqual(await sent,{id:'-20'});
  assert.equal(checks,1);
  socket.emit('message',JSON.stringify({post_type:'notice',notice_type:'group_recall',self_id:900,
    group_id:3,user_id:5,message_id:-10}));
  await assert.rejects(()=>bot.send({groupId:'ob11:900:group:3',replyToId:'-10',sourceIds:['-10'],
    segments:[{type:'mention',target:'sender'},{type:'text',text:'test'}]},AbortSignal.timeout(1000)));
  await assert.rejects(()=>bot.send({groupId:'ob11:900:group:3',replyToId:'unknown',sourceIds:['unknown'],
    segments:[{type:'mention',target:'sender'},{type:'text',text:'test'}]},AbortSignal.timeout(1000)));
  socket.emit('close');
});

test('only confirmed reply loss may retry and every confirmed document rejection uses the safe fallback',async()=>{
  const frames=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(line){frames.push(JSON.parse(line));}});
  const bot=OneBot.attach(config,socket,()=>{});
  const textReply={groupId:'ob11:900:group:3',replyToId:'1',sourceIds:['1'],segments:[{type:'text',text:'test'}]};
  const ordinary=bot.send(textReply,AbortSignal.timeout(1000));
  socket.emit('message',JSON.stringify({echo:frames[0].echo,status:'failed',retcode:100,wording:'send failed'}));
  await assert.rejects(ordinary,{code:'ONEBOT_SEND'});
  assert.equal(frames.length,1);
  const document=bot.send({...textReply,segments:[{type:'document',name:'a.txt',data:Buffer.from('a')}]},
    AbortSignal.timeout(1000));
  socket.emit('message',JSON.stringify({echo:frames[1].echo,status:'failed',retcode:1200,wording:'base64 unsupported'}));
  await assert.rejects(document,{code:'DOCUMENT_UPLOAD'});
  assert.equal(frames.length,2);
  const fallback=bot.send(textReply,AbortSignal.timeout(1000));
  socket.emit('message',JSON.stringify({echo:frames[2].echo,status:'failed',retcode:100,
    wording:'quoted reply expired'}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(frames[3].params.message.map(row=>row.type),['text']);
  socket.emit('message',JSON.stringify({echo:frames[3].echo,status:'failed',retcode:100,wording:'send failed'}));
  await assert.rejects(fallback,{code:'ONEBOT_SEND'});
  assert.equal(frames.length,4);
  socket.emit('close');
});

test('bounded message store evicts old IDs, preserves group order and respects cutoffs across wraparound', () => {
  const store = new InMemoryMessages(3);
  for (const id of ['1', '2', '3', '4', '5']) store.append({ id, groupId: 'a' });
  store.append({ id: '2', groupId: 'b' });
  assert.equal(store.get('a', '2'), undefined);
  assert.equal(store.get('b', '2').id, '2');
  assert.equal(store.get('a', '5').id, '5');
  assert.deepEqual(store.recent('a', '2', 5), []);
  assert.deepEqual(store.recent('a', '4', 8).map(m => m.id), ['3', '4']);
  assert.deepEqual(store.recent('a', '5', 2).map(m => m.id), ['4', '5']);
  assert.equal(store.append({ id: '4', groupId: 'a' }), false);
});

async function openPeer(t, send,brokenContent=false) {
  const dir = mkdtempSync(root + 'tmp/onebot-test-');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const path = dir + '/peer.json';
  writeFileSync(path, JSON.stringify({ ...config, url: 'ws://127.0.0.1:' + server.address().port + '/' }));
  const {personaFile, ...defaults} = JSON.parse(readFileSync(root+'config/harness.defaults.json','utf8'));
  const harness = dir + '/harness.json';
  writeFileSync(harness,JSON.stringify({...defaults,persona:'OneBot transport fixture',directWindowMs:0}));
  if (brokenContent) writeFileSync(dir+'/content.local.json','{"private":"broken"');
  const args = ['bin/harness/cli.js', '--config', harness, '--onebot', path, '--stop-on-eof'];
  if (send) args.push('--onebot-send', '--enable-deepseek');
  const connected = once(server, 'connection');
  const proc = spawn(process.execPath, args, { cwd: root, timeout: 8000,
    env: { ...process.env, NODE_OPTIONS: '--import=' + new URL('./offline-http.mjs',import.meta.url).href,
      ONEBOT_ACCESS_TOKEN: 'fake-key', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '' } });
  const closed = once(proc, 'close');
  t.after(() => {
    proc.kill('SIGKILL');
    for (const ws of server.clients) ws.terminate();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const [socket, request] = await Promise.race([
    connected, closed.then(() => { throw new Error('Host exited before connecting'); }),
  ]);
  assert.equal(request.headers.authorization, 'Bearer fake-key');
  assert.equal(request.url, '/');
  const actions = [];
  socket.on('message', buf => {
    const action = JSON.parse(buf.toString());
    actions.push(action);
    socket.send(JSON.stringify({ echo: 'unrelated', status: 'failed', retcode: 100 }));
    const fail = action.params.message[0].data.id === '-7';
    socket.send(JSON.stringify({ echo: action.echo, status: fail ? 'failed' : 'ok', retcode: fail ? 100 : 0 }));
  });
  const errors=[];
  async function next(type, state) {
    for (;;) {
      const { value } = await lines.next();
      assert.ok(value, 'End of output before ' + type);
      assert.doesNotMatch(value, /fake-key/);
      const e = JSON.parse(value);
      if(e.type==='error')errors.push(e.code);
      if (e.type === type && (!state || e.state === state)) return e;
    }
  }
  assert.equal((await next('onebot')).send, send);
  return { errors,actions, socket, server, next, closed, proc, push: event => socket.send(JSON.stringify(event)) };
}

test('a corrupt content registry disables media but leaves OneBot text replies usable',{timeout:10000},async t=>{
  const peer=await openPeer(t,true,true);
  peer.push(group([at(900),text('你好')]));
  assert.equal((await peer.next('task','completed')).outcome,'replied');
  assert.deepEqual(peer.errors,['CONTENT_SETTINGS']);
  assert.equal(peer.actions[0].params.message[1].data.text,'PI 你好');
  peer.proc.stdin.end();
  assert.equal((await peer.closed)[0],0);
});

test('OneBot CLI only receives by default and sends no actions', { timeout: 10000 }, async t => {
  const peer = await openPeer(t, false);
  peer.socket.send('not json');
  peer.push(group([at(900), text('测试')]));
  assert.equal((await peer.next('received')).id, '-6');
  peer.proc.stdin.end();
  assert.equal((await peer.closed)[0], 0);
  assert.equal(peer.actions.length, 0);
});

test('local WebSocket reuses one connection, correlates echoes and does not retry failed sends', { timeout: 10000 }, async t => {
  const peer = await openPeer(t, true);
  peer.push(group([at(900), text('ignore')], { self_id: 91 }));
  peer.push(group([at(900), text('echo')], { user_id: 900, message_id: -5 }));
  peer.push(group([at(900), text('你好')]));
  peer.push(group([at(900), text('dup')]));
  assert.equal((await peer.next('task', 'completed')).outcome, 'replied');
  peer.push(group([at(900), text('fail')], { message_id: -7 }));
  assert.equal((await peer.next('task', 'failed')).error, 'ONEBOT_SEND');
  peer.push(group('private', { message_type: 'private', sub_type: 'friend', message_id: -8 }));
  await peer.next('task', 'completed');
  assert.deepEqual(peer.actions.map(a => a.action), ['send_group_msg', 'send_group_msg', 'send_private_msg']);
  assert.equal(peer.actions[0].params.message[1].data.text, 'PI 你好');
  assert.equal(peer.actions[2].params.user_id, 5);
  const reconnect = once(peer.server,'connection');
  peer.socket.close();
  assert.equal((await peer.next('onebot')).connected,false);
  const [again, request] = await reconnect;
  assert.equal(request.headers.authorization,'Bearer fake-key');
  assert.equal((await peer.next('onebot')).connected,true);
  const frames = [];
  again.on('message',data=>{
    const frame=JSON.parse(data);
    frames.push(frame);
    again.send(JSON.stringify({echo:frame.echo,status:'ok',retcode:0}));
  });
  again.send(JSON.stringify(group([at(900),text('duplicate')],{message_id:-7})));
  again.send(JSON.stringify(group([at(900),text('after')],{message_id:-9})));
  await peer.next('task','completed');
  assert.deepEqual(frames.map(f=>f.params.message[0].data.id),['-9']);
  peer.proc.stdin.end();
  // The earlier failed delivery still controls the CLI's exit status.
  assert.equal((await peer.closed)[0], 1);
});

test('OneBot dispatches only authorized group and private recalls, then detects missing pongs',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const notices=[];
  let pings=0,closed=0;
  const socket=Object.assign(new EventEmitter(),{readyState:1,ping(){pings++;},terminate(){closed++;this.emit('close');}});
  OneBot.attach(config,socket,()=>assert.fail('not a message'),undefined,(...v)=>notices.push(v));
  const notice=fields=>socket.emit('message',JSON.stringify({
    post_type:'notice',self_id:900,group_id:3,user_id:5,message_id:-13,notice_type:'group_recall',...fields,
  }));
  notice({self_id:1});
  notice({group_id:4});
  notice({notice_type:'friend_recall',user_id:1});
  notice({notice_type:'invalid'});
  notice({});
  notice({notice_type:'friend_recall',group_id:undefined});
  assert.deepEqual(notices,[['ob11:900:group:3','-13','5'],['ob11:900:private:5','-13','5']]);
  t.mock.timers.tick(30000);
  socket.emit('pong');
  t.mock.timers.tick(30000);
  t.mock.timers.tick(30000);
  assert.equal(closed,0);
  t.mock.timers.tick(30000);
  assert.equal(closed,1);
  t.mock.timers.tick(30000);
  assert.equal(pings,3);
});

test('OneBot allows 25 seconds for inline image ACKs, keeps the text deadline and never retries',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const frames=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(line){frames.push(JSON.parse(line));}});
  const bot=OneBot.attach(config,socket,()=>assert.fail('not inbound'));
  t.after(()=>socket.emit('close'));
  const send=segment=>bot.send({groupId:'ob11:900:group:3',replyToId:'1',segments:[segment]},new AbortController().signal);
  const picture={type:'image',data:Buffer.alloc(4*1024*1024)};
  const textTimeout=assert.rejects(send({type:'text',text:'test'}),{code:'ONEBOT_TIMEOUT'});
  const delayed=send(picture);
  const imageTimeout=assert.rejects(send(picture),{code:'ONEBOT_TIMEOUT'});
  t.mock.timers.tick(10000);
  await textTimeout;
  assert.ok(frames[1].params.message[1].data.file.length>5*1024*1024);
  t.mock.timers.tick(14999);
  socket.emit('message',JSON.stringify({echo:frames[1].echo,status:'ok',retcode:0,data:{message_id:23}}));
  assert.deepEqual(await delayed,{id:'23'});
  t.mock.timers.tick(1);
  await imageTimeout;
  assert.equal(frames.length,3);
  socket.send=()=>{throw new Error('socket closed during send');};
  await assert.rejects(send(picture),{code:'ONEBOT_SEND'});
  assert.equal(bot.pending.size,0);
});

test('one explicit target survives a bot mention, group refresh uses trusted role and unknown rich segments never repeat',async()=>{
  const {isProfileCommand,refreshTarget}=await import('../../bin/admin/profiles.js');
  for (const [parts,id] of [[[at(900),at(8),text('刷新画像')],'8'],[[text('刷新我的画像')],'5']]) {
    const sender={};
    const m=decode(config,group(parts,{sender:{role:'admin'}}),[],{sender});
    if (id==='8') {
      assert.ok(m.mentionedBot);
      assert.ok(m.mentionTarget);
      assert.deepEqual(sender.targets,['8']);
    }
    assert.ok(isProfileCommand(m.text,sender.targets));
    assert.equal(refreshTarget(m,sender),id);
    assert.equal(refreshTarget(m,{...sender,role:'member'}),undefined);
  }
  assert.ok(decode(config,group([text('听这首歌'),{type:'music',data:{id:'one'}}])).noRepeat);
  assert.ok(!decode(config,group([text('纯文字')])).noRepeat);
});

test('async upload is unconfirmed, media rejection is not a lost quote and retries repeat the delivery guard',async()=>{
  const frames=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(line){frames.push(JSON.parse(line));}});
  const bot=OneBot.attach(config,socket,()=>{});
  const send=(segment,check)=>bot.send({groupId:'ob11:900:group:3',replyToId:'1',sourceIds:['1'],segments:[segment]},
    AbortSignal.timeout(1000),check);
  const ack=fields=>socket.emit('message',JSON.stringify({echo:frames.at(-1).echo,...fields}));
  const upload=send({type:'document',name:'example.txt',data:Buffer.from('hello')});
  ack({status:'async',retcode:1});
  await assert.rejects(upload,{code:'ONEBOT_SEND'});
  const ordinary=send({type:'text',text:'test'});
  ack({status:'failed',retcode:100,wording:'reply failed: invalid image format'});
  await assert.rejects(ordinary,{code:'ONEBOT_SEND'});
  const cancelled=send({type:'text',text:'test'},()=>{throw Error('revoked');});
  ack({status:'failed',retcode:100,wording:'reply message not found'});
  await assert.rejects(cancelled,/revoked/);
  assert.equal(frames.length,3);
  socket.emit('close');
});

test('OneBot forward expansion is lazy and bound to the original message, and ballot cards are data',async()=>{
  const frames=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(line){frames.push(JSON.parse(line));}});
  let handle,received;
  OneBot.attach(config,socket,(m,docs,images,sender)=>{handle=sender.forward;received=m;});
  socket.emit('message',JSON.stringify(group([text('帮我读一下'),{type:'forward',data:{id:'wire-ref'}}])));
  assert.equal(frames.length,0);
  assert.doesNotMatch(JSON.stringify(received),/wire-ref/);
  const signal=AbortSignal.timeout(1000);
  assert.throws(()=>handle.read('other','5','-6',signal));
  const {implementations}=await import('../../bin/harness/tools/services.js');
  const read=implementations('forward_read').resolve('default');
  const pending=read(s=>handle.read(received.groupId,received.userId,received.id,s),signal);
  assert.equal(frames[0].action,'get_forward_msg');
  assert.deepEqual(frames[0].params,{id:'wire-ref'});
  socket.emit('message',JSON.stringify({echo:frames[0].echo,status:'ok',retcode:0,data:{
    messages:[{sender:{nickname:'hidden'},content:[text('内容'),{type:'forward',data:{id:'nested'}}]}],
  }}));
  assert.deepEqual(await pending,{lines:['内容'],partial:true});
  assert.equal(frames.length,1);
  socket.emit('close');
  const poll=decode(config,group([{type:'vote',data:{title:'周末',options:['周六','周日'],members:['private']}}]));
  assert.equal(userText(poll),'');
  assert.equal(poll.segments[0].activity.snapshot.kind,'poll');
  assert.doesNotMatch(JSON.stringify(poll),/private/);
  const invalid=decode(config,group([{type:'vote',data:{title:'无效'}}]));
  assert.equal(invalid.text,'〔群活动不支持解析〕');
});
