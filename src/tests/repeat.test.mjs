import {learnReviewed} from './sticker-fixtures.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash } from '../../bin/shared/storage.js';
import { createRequire } from 'node:module';
import { fingerprint, stillWebp } from '../../bin/shared/media.js';
import { StickerLibrary } from '../../bin/harness/stickers/library.js';
import { Controller } from '../../bin/admin/controller.js';
import { ImageCache } from '../../bin/admin/images.js';
import { idFor,memberKey } from '../../bin/harness/member-id.js';
import { repeatSettings } from '../../bin/harness/repeat-settings.js';
import { recognitionScope } from '../../bin/harness/recognition.js';
import { loadConfig } from '../../bin/harness/config.js';
import { GroupArchive } from '../../bin/harness/group-archive.js';
import { messageSchema } from '../../bin/harness/contracts.js';
import { Harness } from '../../bin/harness/harness.js';
import { sameRepeatImage } from '../../bin/harness/repeat-image.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { QQGateway, translate } from '../../bin/plugin/qq/gateway.js';
import { gate } from './role-fixtures.mjs';

const config = loadConfig(new URL('../../config/harness.json', import.meta.url));
const sharp=createRequire(new URL('../../bin/package.json',import.meta.url))('sharp');
const groupId = 'qq:123:group:G1';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const image = id => ({attachments:[{id,kind:'image/png'}]});
const post = (id, userId, text = '早上好 🌞', extra = {}) => ({groupId,id,userId,text,...extra});

function setup(t, ports = {},repeat={}) {
  const calls = [], sent = [];
  const models = new ModelRouter(config, 'deepseek', {deepseek:{
    async complete(r) { calls.push(r); return gate(false, '普通闲聊'); },
  }});
  const host = new Harness({...config,repeat:repeatSettings.parse(repeat)},{models,output:{async send(r) { sent.push(r); }}, ...ports});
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

test('ordinary chat between two identical runs reaches the gate without resetting the last echo', async t => {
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
  assert.deepEqual(calls.map(r=>JSON.parse(r.content).triggerIds),[['1'],['4']]);
  assert.deepEqual(sent.map(r=>r.replyToId),['3']);
  for (const [id,user,text] of [['7','a','other'],['8','b','other'],['9','c'],['10','a']])
    host.receive(post(id,user,text));
  await host.flush();
  assert.deepEqual(sent.map(r=>r.replyToId),['3','8','10']);
});

test('last successful echo is scoped by room and survives cooldown and unsuccessful sends',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1777000000000});
  const sent=[];
  const {host}=setup(t,{output:{async send(r){
    sent.push(r.replyToId);
    if (r.replyToId==='failed-b') throw Error('unknown receipt');
  }}},{cooldownSeconds:5});
  const pair=async(id,text,group=groupId)=>{
    for(const u of ['a','b']) host.receive(post(id+'-'+u,u,text,{groupId:group}));
    await host.flush();
    t.mock.timers.tick(5100);
  };
  await pair('one','same');
  await pair('other','same','qq:123:group:other');
  await pair('failed','next');
  await pair('again','same');
  await pair('next','next');
  assert.deepEqual(sent,['one-b','other-b','failed-b','next-b']);
  host.cancelGroups(id=>id===groupId);
  await pair('cleared','next');
  assert.equal(sent.at(-1),'cleared-b');
});

test('last echo distinguishes captions and actual image bytes without using CDN or attachment IDs',async t=>{
  const {host,sent}=setup(t,{repeatImage:async m=>m.id.startsWith('gif')?gif:png});
  const pair=async(key,text)=>{
    for (const user of ['a','b']) host.receive(post(key+user,user,text,image(key+user)));
    await host.flush();
    host.repeater.interrupt(groupId);
  };
  await pair('first','配文');
  await pair('copy','配文');
  await pair('changed','新配文');
  await pair('gif','新配文');
  await pair('back','新配文');
  assert.deepEqual(sent.map(r=>r.replyToId),['firstb','changedb','gifb','backb']);
});

test('automatic reconnect keeps the last echo but never joins a pair across disconnect',async t=>{
  const {host,sent}=setup(t);
  host.receive(post('1','alice','A'));
  host.receive(post('2','bob','A'));
  await host.flush();
  await host.stop(true);
  host.receive(post('3','carol','A'));
  await host.flush();
  host.receive(post('4','dave','A'));
  await host.flush();
  assert.deepEqual(sent.map(r=>r.replyToId),['2']);
  host.receive(post('5','carol','B'));
  await host.flush();
  await host.stop(true);
  host.receive(post('6','dave','B'));
  await host.flush();
  assert.equal(sent.length,1);
  host.receive(post('7','alice','B'));
  await host.flush();
  assert.deepEqual(sent.map(r=>r.replyToId),['2','7']);
});

test('a fresh harness restores only the last confirmed automatic repeat in the same room',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-repeat-'));
  const sent=[];
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let n=0;
  async function run(text,group=groupId,bytes,fail=false) {
    const archive=new GroupArchive(dir,()=>true,()=>assert.fail('archive failure'));
    const {host}=setup(t,{archive,repeatImage:async()=>bytes,output:{async send(reply){
      if (fail) throw Error('no receipt');
      sent.push([group,text,bytes?.length]);
      return archive.sent(reply,{id:'delivery'+n});
    }}});
    try {
      for (const user of ['alice','bob']) {
        const id=String(++n);
        const m=messageSchema.parse(post(id,user,text,{groupId:group,...(bytes?image(id):{})}));
        assert.equal(archive.receive(m),true);
        host.receive(m);
      }
      await host.flush();
      // Ordinary bot responses must neither set nor reset automatic deduplication.
      archive.sent({groupId:group,replyToId:String(n),sourceIds:[String(n)],
        segments:[{type:'text',text:'ordinary'}]},{id:'normal'+n});
    } finally {await host.stop();archive.close();}
  }
  await run('A');
  await run('A');
  assert.equal(sent.length,1);
  await run('A','qq:123:group:G2');
  await run('A','qq:456:group:G1');
  await run('B',groupId,undefined,true);
  await run('A');
  assert.equal(sent.length,3);
  await run('ordinary');
  await run('A');
  await run('A',groupId,png);
  await run('A',groupId,png);
  await run('B',groupId,png);
  await run('B',groupId,gif);
  assert.deepEqual(sent.slice(3),[
    [groupId,'ordinary',undefined],[groupId,'A',undefined],[groupId,'A',png.length],
    [groupId,'B',png.length],[groupId,'B',gif.length],
  ]);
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

test('PNG sticker, recompressed photo from the same sender, then another member repeating the sticker',async t=>{
  const pixels=Buffer.alloc(96*96*3);
  for(let i=0;i<96*96;i++){
    pixels[i*3]=2*(i%96);
    pixels[i*3+1]=2*Math.floor(i/96);
    pixels[i*3+2]=110;
  }
  const encode=codec=>execFileSync('ffmpeg',[
    '-v','error','-f','rawvideo','-s','96x96','-pix_fmt','rgb24','-i','pipe:0',
    '-frames:v','1','-threads','1','-c:v',codec,'-f','image2pipe','pipe:1',
  ],{input:pixels});
  const sticker=encode('png'),photo=encode('mjpeg');
  const {host,sent}=setup(t,{repeatImage:async m=>m.id==='2'?photo:sticker});
  for (const [id,userId] of [['1','a'],['2','a'],['3','b']]) {
    host.receive(post(id,userId,id==='2'?'':'〔表情包〕',image(id)));
    await host.flush();
  }
  assert.deepEqual(sent.map(r=>r.sourceIds),[['2','3']]);
  assert.deepEqual(sent[0].segments,[{type:'image',data:sticker}]);
  const cached=[];
  const other=setup(t,{
    repeatImage:async m=>m.id.startsWith('p') ? photo : sticker,
    cachedEcho:async (group,digest)=>{cached.push([group,digest]);return sticker;},
  });
  for (const prefix of ['sticker','photo']) {
    for (const user of ['a','b']) other.host.receive(post(prefix+user,user,'',image(prefix+user)));
    await other.host.flush();
    other.host.repeater.interrupt(groupId);
  }
  assert.equal(other.sent.length,1);
  assert.deepEqual(cached,[[groupId,fingerprint(sticker)]]);
  // A tiny changed region can carry the entire meaning of a sticker.
  for(let y=60;y<65;y++)pixels.fill(255,3*(y*96+5),3*(y*96+10));
  assert.equal(await sameRepeatImage(sticker,encode('png'),new AbortController().signal),false);
  assert.equal(await sameRepeatImage(gif,Buffer.concat([gif,gif]),new AbortController().signal),false);
});

test('a recompressed repeat credits one eligible grant, even if only the first image is indexed',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-repeat-usage-'));
  let now=Date.now();
  const library=new StickerLibrary(dir,()=>{},()=>assert.fail('sticker storage'),()=>now);
  t.after(async()=>{await library.close();rmSync(dir,{recursive:true,force:true});});
  const raw={width:64,height:64,channels:3};
  const pixels=Buffer.alloc(raw.width*raw.height*3,100);
  for(let i=0;i<raw.width*raw.height;i++)pixels[i*3]=40+i%raw.width;
  const first=await sharp(pixels,{raw}).png().toBuffer();
  const photo=await sharp(pixels,{raw}).jpeg({quality:75}).toBuffer();
  assert.equal((await sharp(photo).raw().toBuffer()).equals(pixels),false);
  await library.upload(first,'无语');
  learnReviewed(library,post('stored','a','',image('original')),first,
    {summary:'小猫捂脸',sticker:{reusable:true,mood:'无语',scene:'听到离谱发言'}},()=>true);
  await library.idle();
  const foreign='qq:123:group:G2';
  const sent=[];
  const {host}=setup(t,{stickers:library,repeatImage:async m=>m.userId==='a'?first:photo,
    output:{async send(reply){
      if (reply.replyToId==='failed2') throw new Error('uncertain');
      sent.push(reply);
    }}});
  const repeat=async(room,id)=>{
    for(const [suffix,user] of [['1','a'],['2','b']])
      host.receive({...post(id+suffix,user,'',image(id+suffix)),groupId:room});
    await host.flush();
    await library.idle();
  };
  const usage=()=>[hash(groupId),'global'].map(scope=>library.list(scope).items[0].uses);
  now+=29*86400000;
  await repeat(groupId,'local');
  assert.deepEqual(usage(),[1,0]);
  await repeat(foreign,'shared');
  assert.deepEqual(usage(),[1,1]);
  await repeat('qq:123:group:G3','failed');
  assert.deepEqual(usage(),[1,1]);
  assert.equal(sent.length,2);
  assert.deepEqual(sent[0].segments,[{type:'image',data:photo}]);
  assert.equal(library.list(hash(foreign)).items.length,0);
  now+=2*86400000;
  await library.prune();
  assert.deepEqual(usage(),[1,1]);
});

test('WebP with ANIM inside EXIF remains comparable but an animation cannot match its first frame',async()=>{
  const raw={width:32,height:32,channels:3};
  const pixels=Buffer.alloc(raw.width*raw.height*3,100);
  const still=await sharp(pixels,{raw}).withExif({IFD0:{ImageDescription:'ANIM'}}).webp({lossless:true}).toBuffer();
  const frame=await sharp(pixels,{raw}).png().toBuffer();
  assert.ok(still.includes('ANIM'));
  assert.equal(stillWebp(still),true);
  const signal=AbortSignal.timeout(5000);
  assert.equal(await sameRepeatImage(still,frame,signal),true);
  const animated=await sharp(Buffer.concat([pixels,Buffer.alloc(pixels.length,200)]),
    {raw:{...raw,height:64,pageHeight:32}}).webp({lossless:true,delay:[100,100]}).toBuffer();
  assert.equal(stillWebp(animated),false);
  assert.equal(await sameRepeatImage(animated,frame,signal),false);
  assert.equal(await sameRepeatImage(animated,animated,signal),true);
  const flagged=Buffer.from(still);
  assert.equal(flagged.toString('ascii',12,16),'VP8X');
  flagged[20]|=2;
  assert.equal(stillWebp(flagged),false);
  assert.equal(stillWebp(still.subarray(0,-1)),false);
});

test('a second GIF repeats while vision is blocked in a previous window and suppresses the stale reply',
  {timeout: 4000}, async t => {
    const dir = mkdtempSync(join(tmpdir(),'pot-blocked-vision-'));
    const started = Promise.withResolvers(), release = Promise.withResolvers(), delivered = Promise.withResolvers();
    const downloads = [], calls = [], replies = [];
    const cache = new ImageCache(dir, config.imageCache, {
      async describeImage() {
        started.resolve();
        await release.promise;
        return {summary:'GIF', samples:2};
      },
    }, async ({id}) => { downloads.push(id); return gif; });
    const sources = m => [{id:m.attachments[0].id,url:'unused'}];
    const h = new Harness({...config,maxBatch:1}, {
      models:{async ask(role){calls.push(role);return gate(false,'普通闲聊');}},
      repeatImage:(m,s)=>cache.original(m,m.attachments[0].id,sources(m),s),
      output:{async send(reply){replies.push(reply);delivered.resolve();}},
    });
    t.after(async () => { release.resolve(); await h.stop(); cache.close(); rmSync(dir,{recursive:true,force:true}); });
    const push = id => h.receive(post(id,id,'',image(id)),(m,s)=>cache.enrich(m,sources(m),s,undefined,()=>{}));
    push('a');
    await started.promise;
    push('b');
    await delivered.promise;
    assert.equal(replies[0].replyToId,'b');
    assert.deepEqual(replies[0].segments,[{type:'image',data:gif}]);
    release.resolve();
    await h.flush();
    assert.deepEqual(downloads,['a','b']);
    assert.equal(replies.length,1);
    assert.deepEqual(calls,[]);
  });

test('cancelling a queued repeat also aborts its independent original lookup', async t => {
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const {host,sent}=setup(t,{repeatImage:async (_,signal)=>{
    started.resolve(signal);
    await release.promise;
    return png;
  }});
  host.receive(post('1','a','',image('i')));
  host.receive(post('2','b','',image('j')));
  const signal=await started.promise;
  host.cancelGroups(()=>true);
  assert.ok(signal.aborted);
  release.resolve();
  await host.flush();
  assert.equal(sent.length,0);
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
  t.after(async()=>{await panel.shutdown();cache.close();rmSync(dir,{recursive:true,force:true});});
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
  await panel.chat.stickers.idle();
  const {items}=panel.stickers.list({scope:hash(groupId)});
  // A platform wrapper and a successful repeat alone cannot authorize collection.
  assert.deepEqual(items,[]);
  assert.deepEqual(downloads,['A.0','B.0','C.0']);
  assert.equal(calls.length,0);
  assert.equal(sent.length,1);
  assert.equal(sent[0].replyToId,'B');
  assert.deepEqual(sent[0].segments,[{type:'image',data:gif}]);
  assert.doesNotMatch(JSON.stringify(panel.snapshot()),/rkey=/);
  assert.equal(panel.snapshot().entries.live.some(item=>item.label?.includes('自动复读')),true);
});

test('repeat settings use distinct speakers, group overrides and manual scoped IDs, including short user IDs',async t=>{
  const group2='qq:123:group:G2',ignored=idFor(memberKey(groupId,'b'));
  const {host,sent}=setup(t,{},{
    minMembers:3,ignoredMembers:[ignored],groups:{[recognitionScope(group2)]:{minMembers:2}},
  });
  for(const [id,u] of [['1','a'],['2','b'],['3','c'],['4','a'],['5','a']])host.receive(post(id,u));
  await host.scheduler.idle();
  assert.equal(sent.length,0);
  host.receive(post('6','d'));
  await host.flush();
  assert.deepEqual(sent[0].sourceIds,['3','5','6']);
  for (const u of ['a','b'])host.receive(post(u,u,'hi',{groupId:group2}));
  await host.flush();
  assert.equal(sent.length,2);
  assert.equal(sent[1].groupId,group2);
  for (const invalid of [{minMembers:1},{cooldownSeconds:-1},{ignoredMembers:['Alice']},{unknown:true}])
    assert.equal(repeatSettings.safeParse(invalid).success,false);
});

test('cooldown starts at confirmed delivery and does not cross groups or survive a disabled rule',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1777000000000});
  const off='qq:123:group:disabled';
  const {host,sent}=setup(t,{}, {cooldownSeconds:30,groups:{[recognitionScope(off)]:{enabled:false}}});
  const pair=async (label,group=groupId)=>{
    for(const user of ['x','y'])host.receive(post(label+user,user,label,{groupId:group}));
    await host.flush();
  };
  await pair('one');
  await pair('two');
  await pair('three','qq:123:group:other');
  await pair('off',off);
  t.mock.timers.tick(30000);
  await pair('four');
  assert.deepEqual(sent.map(r=>r.replyToId),['oney','threey','foury']);
});

test('three-person image repeats require a complete chain of matching originals',async t=>{
  const {host,sent}=setup(t,{repeatImage:async m=>m.id==='1'?gif:png},{minMembers:3});
  for (const id of ['1','2','3'])host.receive(post(id,'member'+id,'',image(id)));
  await host.flush();
  assert.equal(sent.length,0);
  host.receive(post('4','member4','',image('4')));
  await host.flush();
  assert.deepEqual(sent[0].sourceIds,['2','3','4']);
});

test('an uncertain repeat consumes its own run once and keeps an unrelated question in the batch',async t=>{
  const failed=[],sends=[];
  const {host,calls}=setup(t,{onRepeatFailure:group=>failed.push(group),output:{
    async send(reply){sends.push(reply);throw Error('receipt unknown');},
  }});
  host.receive(post('1','c','明天几点见？'));
  host.receive(post('2','a'));
  host.receive(post('3','b'));
  await host.flush();
  assert.deepEqual(failed,[groupId]);
  assert.equal(sends.length,1);
  assert.ok(sends[0].repeat);
  assert.deepEqual(calls.map(r=>JSON.parse(r.content).triggerIds),[['1']]);
});

for (const busy of [false,true]) test('recall during cached image comparison preserves the next message '+(busy?'behind another turn':'in an idle room'),
  {timeout:5000},async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers(),room=Promise.withResolvers();
  const {host,calls,sent}=setup(t,{
    repeatImage:async m=>m.id.startsWith('old')?gif:png,
    cachedEcho:async()=>{started.resolve();await release.promise;return gif;},
  });
  const pair=key=>{for (const user of ['a','b']) host.receive(post(key+user,user,'same',image(key+user)));};
  pair('old');
  await host.flush();
  host.repeater.interrupt(groupId);
  if (busy) host.scheduler.schedule('direct',groupId,[],async()=>{await room.promise;return 'observed';});
  pair('new');
  await started.promise;
  host.withdraw(groupId,'newa','a');
  release.resolve();room.resolve();
  await host.flush();
  assert.deepEqual(sent.map(r=>r.replyToId),['oldb']);
  assert.deepEqual(calls.map(r=>JSON.parse(r.content).triggerIds),[['newb']]);
  assert.equal(host.repeater.covered(host.messages.get(groupId,'newb')),false);
});
