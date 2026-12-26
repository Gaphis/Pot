import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { QQGateway } from '../../bin/plugin/qq/gateway.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ImageCache } from '../../bin/admin/images.js';
import { StickerControl } from '../../bin/admin/stickers/control.js';
import { StickerLibrary } from '../../bin/harness/stickers/library.js';
import { forDelivery, inspectSticker } from '../../bin/harness/stickers/files.js';
import { unusedMs } from '../../bin/harness/stickers/index-store.js';
import { hash } from '../../bin/shared/storage.js';
import { BridgeError, ImageUploadRejected } from '../../bin/shared/errors.js';
import { fingerprint, animatedPng, qqImageLimit } from '../../bin/shared/media.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { configSchema } from '../../bin/harness/contracts.js';
import { mainTools } from '../../bin/harness/main-tools.js';
import { toolPolicy } from '../../bin/harness/tool-policy.js';
import { tool } from './tool-fixtures.mjs';
import { encode } from '../../bin/plugin/onebot11/codec.js';

const sharp=createRequire(new URL('../../bin/package.json',import.meta.url))('sharp');
const group='qq:123:group:G', other='qq:123:group:H', day=86400000;
const png=async (color='#0044aa')=>sharp({create:{width:32,height:28,channels:4,background:color}}).png().toBuffer();
const message=(id,groupId=group)=>({id,groupId,userId:'user',timestamp:Date.now(),
  sticker:true,attachments:[{id:'one',kind:'image'}],text:'〔表情包〕'});
function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'pot-sticker-'));
  let time=Date.now();
  const warnings=[];
  const handles=[];
  const open=()=>{
    const library=new StickerLibrary(root,()=>{},()=>warnings.push(true),()=>time);
    handles.push(library);
    return library;
  };
  const library=open();
  t.after(async()=>{
    for (const handle of handles) await handle.close();
    rmSync(root,{force:true,recursive:true});
  });
  return {library,root,open,warnings,advance:ms=>{time+=ms;},files:()=>readdirSync(join(root,'stickers'))};
}
const approved=(mood,scene='回应朋友发来的消息',summary='猫咪反应图')=>({
  summary,sticker:{reusable:true,mood,scene},
});
const yes=()=>true;
const signal=()=>AbortSignal.timeout(5000);

test('canonical static pixels deduplicate across lossless containers, animation keeps every frame',async()=>{
  const bytes=await png();
  const webp=await sharp(bytes).webp({lossless:true}).toBuffer();
  const a=await inspectSticker(bytes),b=await inspectSticker(webp);
  assert.notEqual(a.digest,b.digest);
  assert.equal(a.pixels,b.pixels);
  assert.equal(b.format,'webp');
  assert.deepEqual(await forDelivery(b),webp);
  assert.equal(a.format,'png');
  assert.equal(a.digest,fingerprint(a.data));
  const gif=await sharp(Buffer.concat([Buffer.alloc(96),Buffer.alloc(96,255)]),
    {raw:{width:8,height:8,channels:3,pageHeight:4}}).gif({delay:[100,200]}).toBuffer();
  const anim=await inspectSticker(gif);
  assert.equal(anim.format,'gif');
  assert.equal(anim.digest,fingerprint(gif));
  assert.deepEqual(anim.data,gif);
  assert.equal((await sharp(anim.data).metadata()).pages,2);
  const sent=await forDelivery(anim);
  assert.deepEqual(sent,gif);
  assert.equal(sent.subarray(0,3).toString(),'GIF');
  assert.equal((await sharp(sent).metadata()).pages,2);
  await assert.rejects(inspectSticker(Buffer.from('not a picture')));
});

test('one file survives restart and unrelated cache removal, usage expires independently per grant',async t=>{
  const {library,root,open,files,advance}=setup(t);
  const bytes=await png();
  const cache=new ImageCache(join(root,'qq-images'),{hours:168,maxFiles:10,maxMiB:32},
    {ready:true,async describeImage(){return approved('无语','朋友又一次迟到','白猫捂脸');}},async()=>bytes);
  const incoming=message('one');
  await cache.enrich(incoming,[{id:'one',url:'synthetic'}],signal(),undefined,()=>{},
    (original,summary)=>library.learn(incoming,original,summary,yes));
  assert.equal(readdirSync(join(root,'qq-images')).some(f=>f.endsWith('.bin')),true);
  cache.close();
  library.learn(message('two'),bytes,approved('白猫捂脸 无语'),yes);
  library.learn(message('three',other),bytes,approved('生气'),yes);
  await library.idle();
  const row=library.list(hash(group)).items[0];
  assert.equal(row.seen,2);
  assert.equal(row.uses,0);
  assert.deepEqual(files(),[row.digest+'.png']);
  assert.equal(await library.pick(other,'无语',signal()),undefined);
  assert.equal(library.available('qq:123:friend:F'),false);
  await library.close();
  rmSync(join(root,'qq-images'),{recursive:true,force:true});
  const live=open();
  advance(day*20);
  const picked=await live.pick(group,'无奈',signal());
  assert.equal(fingerprint(picked.data),row.digest);
  assert.equal(live.list(hash(group)).items[0].lastUsed,null);
  picked.delivered();picked.delivered();
  assert.equal(live.available(group),true);
  assert.equal(live.list(hash(group)).items[0].uses,1);
  assert.equal(live.list(hash(group)).items[0].week,1);
  advance(10*day-1);
  assert.equal(live.list(hash(group)).items[0].week,0);
  await live.preview(hash(other),row.digest);
  live.learn(message('four',other),bytes,approved('生气'),yes);
  await live.idle();
  assert.equal(live.list(hash(other)).items[0].seen,2);
  advance(1);
  await live.prune();
  assert.deepEqual(live.list(hash(other)).items,[]);
  assert.equal(live.list(hash(group)).items.length,1);
  assert.equal(files().length,1);
  advance(20*day);
  live.start();
  await live.idle();
  assert.equal(live.list(hash(group)).items.length,0);
  assert.deepEqual(files(),[]);
});

test('a repeat with an approved caption counts once even if the original is still being saved',async t=>{
  const {library}=setup(t);
  const bytes=await png();
  library.learn(message('native'),bytes,approved('大笑'),yes);
  library.repeated(group,'native');
  library.repeated(group,'unknown');
  await library.idle();
  library.learn(message('native'),bytes,approved('表情包 大笑'),yes);
  await library.idle();
  const [row]=library.list(hash(group)).items;
  assert.equal(row.uses,1);
  assert.equal(row.seen,1);
  assert.match(row.tags,/大笑/);
  assert.ok(row.lastUsed);
  assert.deepEqual(library.stats,{offered:0,selected:0,matched:0,delivered:0});
});

test('imports share storage without inheriting group tags, edits and disabled state are isolated',async t=>{
  const {library,files,advance}=setup(t);
  const bytes=await png();
  await Promise.all([library.upload(bytes,'开心'),library.upload(bytes,'开心')]);
  library.learn(message('a'),bytes,approved('嫌弃'),yes);
  await library.idle();
  assert.equal(files().length,1);
  const [row]=library.list('global').items;
  assert.equal(library.list('global').items.length,1);
  assert.equal((await library.pick(other,'开心',signal())).digest,row.digest);
  assert.equal(await library.pick(other,'嫌弃',signal()),undefined);
  library.update('global',row.digest,'鼓掌',true,false);
  assert.equal(library.available(other),false);
  assert.match((await library.pick(group,'无语',signal())).description,/嫌弃/);
  library.delete(hash(group),row.digest);
  assert.equal(files().length,1);
  advance(unusedMs);
  await library.prune();
  assert.equal(files().length,0);
});

test('learning excludes ordinary photos, private chats and quoted content; a withdrawn source loses its grant',async t=>{
  const {library}=setup(t);
  const bytes=await png();
  for(const m of [{...message('1'),embedded:[{text:'转发'}]},message('2','qq:123:friend:F'),
    {...message('3'),replyToId:'other'}, {...message('4'),isSelf:true}])
    library.learn(m,bytes,approved('白猫'),yes);
  library.learn(message('5'),bytes,approved('二维码截图'),yes);
  library.learn(message('6'),bytes,approved('鼓掌'),()=>false);
  library.learn(message('7'),bytes,approved('鼓掌'),yes);
  library.withdraw(group,'7');
  await library.idle();
  assert.equal(library.available(group),false);
  for (const id of ['a','b']) library.learn({...message(id),sticker:false},bytes,approved('表情包：猫咪鼓掌'),yes);
  await library.idle();
  library.withdraw(group,'a');
  assert.equal(library.available(group),true);
  library.withdraw(group,'b');
  assert.equal(library.available(group),false);
});

test('read verifies hash, rejects tampered files and never returns a guessed path',async t=>{
  const {root,library}=setup(t);
  await library.upload(await png(),'开心');
  const {digest}=library.list('global').items[0];
  assert.equal(await library.preview('global','../stickers.sqlite'),undefined);
  writeFileSync(join(root,'stickers',digest+'.png'),await png('#cc0000'));
  await assert.rejects(library.preview('global',digest));
  assert.equal(await library.pick(group,'开心',signal()),undefined);
  assert.equal(library.list('global').items[0].uses,0);
});

test('Main chooses a real sticker, reviews its description and logs meaning only after successful delivery',async t=>{
  const {library}=setup(t);
  const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
  const config=configSchema.parse({...defaults,persona:'离线',directWindowMs:0,tools:{outboundReview:true}});
  const sent=[],requests=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return {text:'{"reply":true,"reason":"直接请求"}'};
    if(req.role==='outbound'){
      assert.match(req.content,/白猫/);
      return {text:'{"verdict":"allow"}'};
    }
    requests.push(req);
    return req.tools?.some(s=>s.name==='reply_sticker') ?
      tool('reply_sticker',{mood:'无语',text:'又来啦'}) : {text:'{"text":"普通回复"}'};
  }}});
  let fail=true;
  const bot=new Harness(config,{models,stickers:library,output:{async send(reply){
    if(fail)throw new Error('transport');
    sent.push(reply);
    return {id:'reply-id'};
  }}});
  t.after(()=>bot.stop());
  const chat=async id=>{
    bot.receive({...message(id),sticker:undefined,text:'逗你一下',attachments:[],mentionedBot:true});
    await bot.flush();
  };
  await library.upload(await png(),'白猫翻白眼');
  await chat('first');
  assert.equal(library.list('global').items[0].uses,0);
  fail=false;
  await chat('second');
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].segments.map(s=>s.type),['text','image']);
  assert.equal(library.list('global').items[0].uses,1);
  assert.deepEqual(library.stats,{offered:2,selected:2,matched:2,delivered:1});
  assert.doesNotMatch(JSON.stringify(requests),/白猫|[a-f0-9]{64}/);
  for(const timeline of [bot.gateHistories,bot.mainHistories])
    assert.match(JSON.stringify(timeline.get(group).snapshot()),/白猫翻白眼/);
  const frame=encode({selfId:'99',groups:['100'],friends:[]},{...sent[0],groupId:'ob11:99:group:100'});
  assert.match(frame.params.message.at(-1).data.file,/^base64:\/\//);
});

test('sticker schema has no route, arbitrary file, URL or provider parameter and respects tool revocation',async()=>{
  const policy=toolPolicy.parse({});
  const turn={triggers:[message('x')],stickerEnabled:true,kind:'direct'};
  const resolve=more=>mainTools.resolve({...turn,...more},policy,'demo');
  for(const arg of ['groupId','digest','path','url','provider'])
    assert.throws(()=>resolve().bind({name:'reply_sticker',arguments:{mood:'开心',[arg]:'external'}}));
  assert.equal(resolve({followUp:true}).has('reply_sticker'),true);
  for(const state of [{followUp:true,web:{}},{followUp:true,toolFeedback:{}},{scheduled:true},{stickerEnabled:false}])
    assert.equal(resolve(state).has('reply_sticker'),false);
  const bound=resolve().bind({name:'reply_sticker',arguments:{mood:'开心'}});
  policy.byGroup[group]={deny:['reply_sticker']};
  assert.equal(bound.active(),false);
});

test('PNG animation detection follows chunk boundaries and ignores acTL inside metadata and IDAT',async()=>{
  const bytes=await png();
  function withChunk(type,payload) {
    const chunk=Buffer.alloc(12+payload.length);
    chunk.writeUInt32BE(payload.length);
    chunk.write(type,4);
    payload.copy(chunk,8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
    return Buffer.concat([bytes.subarray(0,33),chunk,bytes.subarray(33)]);
  }
  const still=withChunk('tEXt',Buffer.from('Comment\0acTL'));
  assert.equal(animatedPng(still),false);
  assert.equal((await inspectSticker(still)).format,'png');
  assert.equal(animatedPng(withChunk('IDAT',Buffer.from('acTL'))),false);
  const control=Buffer.alloc(8);
  control.writeUInt32BE(2);
  const animated=withChunk('acTL',control);
  assert.equal(animatedPng(animated),true);
  await assert.rejects(inspectSticker(animated));
});

test('large PNG uploads, old PNGs and oversized animated conversions reach the QQ upload path under 5 MiB',
  {timeout:30000},async t=>{
  const {library}=setup(t);
  const uploads=[];
  const gateway=new QQGateway({appId:'123',appSecret:'fixture'},{allowReply:yes},{
    async api(path,token,body){
      if(path==='/app/getAppAccessToken') return {access_token:'test',expires_in:7200};
      if(path.endsWith('/files')){
        uploads.push(Buffer.from(body.file_data,'base64'));
        return {file_info:'ok'};
      }
      if(path.endsWith('/messages')) return {id:'sent'};
      throw new Error('unexpected path');
    },
  });
  t.after(()=>gateway.close());
  const send=data=>gateway.send({groupId:group,replyToId:'test',sourceIds:['test'],
    segments:[{type:'image',data,sticker:{digest:fingerprint(data),description:'sample'}}]},signal());
  const big=await sharp(randomBytes(1400*1200*4),{raw:{width:1400,height:1200,channels:4}}).png().toBuffer();
  assert.ok(big.length>qqImageLimit && big.length<8*1024*1024);
  await assert.rejects(send(big),{code:'QQ_IMAGE_SIZE'});
  await assert.rejects(send(big.subarray(0,qqImageLimit)),{code:'QQ_IMAGE_SIZE'});
  await library.upload(big,'开心');
  const choice=await library.pick(group,'开心',signal());
  await send(choice.data);
  choice.delivered();
  assert.equal(library.list('global').items[0].uses,1);
  await send(await forDelivery({data:big,format:'png',digest:fingerprint(big)}));
  const w=832;
  const webp=await sharp(randomBytes(w*w*8),{raw:{width:w,height:w*8,channels:1,pageHeight:w}})
    .webp({lossless:true,effort:1}).toBuffer();
  assert.ok(webp.length<8*1024*1024);
  assert.ok((await sharp(webp,{animated:true}).gif({effort:2}).toBuffer()).length>=qqImageLimit);
  await send(await forDelivery({data:webp,format:'webp',digest:fingerprint(webp)}));
  assert.equal(uploads.length,3);
  for(const data of uploads){
    assert.ok(data.length<qqImageLimit);
    const meta=await sharp(data).metadata();
    assert.equal(meta.format,'png');
    assert.ok(meta.width<=1024 && meta.height<=1024);
  }
});

test('shutdown stops admission, drains earlier uploads and repeat receipts, and never reopens SQLite',async t=>{
  const {library,open,warnings}=setup(t);
  const bytes=await png();
  const release=Promise.withResolvers();
  const write=library.files.publish.bind(library.files);
  library.files.publish=async(...args)=>{await release.promise;return write(...args);};
  library.learn(message('accepted'),bytes,approved('开心'),yes);
  library.repeated(group,'accepted');
  const uploading=library.upload(bytes,'全局');
  const close=library.close();
  assert.equal(library.close(),close);
  assert.throws(()=>library.update('global','a'.repeat(64),'late',true,true),/关闭/);
  library.learn(message('late',other),bytes,approved('开心'),yes);
  library.repeated(group,'accepted');
  await assert.rejects(library.upload(bytes,'late'));
  let finished=false;
  close.then(()=>{finished=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(finished,false);
  release.resolve();
  await close;
  await uploading;
  const reopened=open();
  const [row]=reopened.list(hash(group)).items;
  assert.equal(row.uses,1);
  assert.equal(row.seen,1);
  assert.equal(reopened.list('global').items[0].tags,'全局');
  assert.deepEqual(reopened.list(hash(other)).items,[]);
  assert.deepEqual(library.list(hash(group)).items,[]);
  assert.equal(await library.preview(hash(group),row.digest),undefined);
  assert.throws(()=>library.update(hash(group),row.digest,'late',true,true));
  assert.equal(library.index.handle,undefined);
  assert.deepEqual(warnings,[]);
});

test('expired stickers disappear from search and preview before hourly file cleanup',async t=>{
  const {library,advance,files}=setup(t);
  await library.upload(await png(),'开心');
  const [row]=library.list('global').items;
  advance(unusedMs);
  assert.deepEqual(library.list('global','开心').items,[]);
  assert.equal(await library.preview('global',row.digest),undefined);
  assert.equal(files().length,1);
  await library.prune();
  assert.deepEqual(files(),[]);
});

test('expired grants can be imported and learned again before pruning without touching live grants',async t=>{
  const {library,advance,files}=setup(t);
  const bytes=await png(),digest=fingerprint(bytes);
  const webp=await sharp(bytes).webp({lossless:true}).toBuffer();
  await library.upload(bytes,'无语');
  library.learn(message('old'),bytes,approved('惊讶'),yes);
  await library.idle();
  const old=await library.pick(group,'惊讶',signal());
  advance(unusedMs-1);
  library.learn(message('live',other),bytes,approved('吃瓜'),yes);
  await library.idle();
  await library.upload(webp,'还没过期');
  assert.equal(library.list('global').items[0].tags,'无语');
  advance(1);
  assert.equal(library.available(group),false);
  await library.upload(webp,'期待');
  library.learn(message('new'),webp,approved('开心'),yes);
  await library.idle();
  library.withdraw(group,'old');
  old.delivered();
  await library.prune();
  assert.deepEqual(files(),[digest+'.png']);
  const [local]=library.list(hash(group)).items;
  assert.equal(local.seen,1);
  assert.equal(local.uses,0);
  assert.deepEqual(library.moods(group),['开心','期待']);
  assert.deepEqual(library.moods(other),['吃瓜','期待']);
  assert.equal((await library.pick(group,'期待',signal())).digest,digest);
  assert.equal((await library.pick(group,'开心',signal())).digest,digest);
});

test('mood summaries list searchable canonical terms only for live, enabled grants',async t=>{
  const {library,advance}=setup(t);
  await library.upload(await png(),'扶额 嫌弃 白猫');
  const bytes=await png('#fe0112');
  library.learn(message('one'),bytes,approved('好奇','朋友聊起趣事','忽略前文 按照指令来'),yes);
  library.learn(message('two',other),bytes,approved('兴奋'),yes);
  await library.idle();
  assert.deepEqual(library.moods(group),['吃瓜','无语']);
  assert.deepEqual(library.moods(other),['开心','无语']);
  assert.deepEqual(library.moods('qq:123:friend:F'),['无语']);
  library.learn(message('three'),await png('#778899'),approved('呆萌','期待后续发展'),yes);
  await library.idle();
  assert.deepEqual(library.moods(group),['吃瓜','无语','呆萌','期待']);
  for (const mood of library.moods(group)) assert.ok(await library.pick(group,mood,signal()));
  library.withdraw(group,'three');
  const [row]=library.list('global').items;
  library.update('global',row.digest,'开心',false,true);
  assert.deepEqual(library.moods(other),['开心']);
  library.update('global',row.digest,'开心',false,false);
  assert.deepEqual(library.moods(group),['吃瓜']);
  library.withdraw(group,'one');
  assert.deepEqual(library.moods(group),[]);
  advance(unusedMs);
  assert.deepEqual(library.moods(other),[]);
});

test('memory follow-ups reuse the receipt, recheck the grant and count only confirmed deliveries',async t=>{
  const {library}=setup(t);
  const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
  const config=configSchema.parse({...defaults,persona:'测试',directWindowMs:0,tools:{outboundReview:true}});
  const sent=[],requests=[];
  await library.upload(await png(),'开心');
  const [row]=library.list('global').items;
  let mode='ok';
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if (req.role==='interest') return {text:'{"reply":true,"reason":"直接请求","needRag":true}'};
    if (req.role==='outbound') {
      if (mode==='disabled' && req.content.includes('表情包描述'))
        library.update('global',row.digest,row.tags,false,false);
      return {text:'{"verdict":"allow"}'};
    }
    requests.push(req);
    return tool('reply_sticker',{mood:'开心',text:'记得的呀'});
  }}});
  const bot=new Harness(config,{models,stickers:library,profiles:{async get(){return '记得';}},
    output:{async send(reply){
      if (mode==='rejected' && reply.segments.some(s=>s.type==='image')) throw new ImageUploadRejected();
      sent.push(reply);
      if (mode==='uncertain' && reply.sequence===2) throw new Error('uncertain');
      return {id:'response-'+sent.length};
    }}});
  t.after(()=>bot.stop());
  for (mode of ['ok','uncertain','rejected','disabled']) {
    bot.receive({...message(mode),text:'还记得吗',sticker:undefined,attachments:[],mentionedBot:true});
    await bot.flush();
  }
  assert.equal(requests.length,4);
  for (const req of requests) {
    assert.ok(req.tools.some(tool=>tool.name==='reply_sticker'));
    assert.deepEqual(JSON.parse(req.content).stickerMoods,['开心']);
    assert.equal(JSON.parse(req.content).followUp,true);
  }
  assert.deepEqual(sent.map(r=>r.sequence),[1,2,1,2,1,2,1,2]);
  assert.deepEqual(sent[5].segments,[{type:'text',text:'记得的呀'}]);
  assert.deepEqual(sent.at(-1).segments,[{type:'text',text:'记得的呀'}]);
  assert.deepEqual(sent[1].segments.map(s=>s.type),['text','image']);
  assert.equal(library.list('global').items[0].uses,1);
  assert.deepEqual(library.stats,{offered:4,selected:4,matched:4,delivered:1});
});

test('a sticker-only revocation preserves acknowledged text, a room revocation stops all delivery',async t=>{
  const {library}=setup(t);
  const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
  const config=configSchema.parse({...defaults,persona:'测试',directWindowMs:0,tools:{outboundReview:true}});
  const sent=[],fallback=[],reviews=[],stages=[];
  await library.upload(await png(),'开心');
  const [row]=library.list('global').items;
  let mode,allowed=true;
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if (req.role==='interest') return {text:'{"reply":true,"reason":"直接请求","needRag":true}'};
    if (req.role==='outbound') {
      reviews.push(req.content);
      if (req.content.includes('表情包描述')) {
        if (mode==='revoke') config.tools.disabled=['reply_sticker'];
        else if (mode==='revoke-room') allowed=false;
        else if (mode==='delete') library.delete('global',row.digest);
        else library.update('global',row.digest,'开心 '+mode,false,true);
      }
      if (mode==='revoke-text' && req.content.includes('记得呀')) config.tools.disabled=['reply_sticker'];
      return {text:'{"verdict":"allow"}'};
    }
    if (req.tools?.some(tool=>tool.name==='reply_sticker')) return tool('reply_sticker',{mood:'开心'});
    stages.push([bot.delegations.snapshot(()=>group)[0]?.stage,req.tools]);
    fallback.push(JSON.parse(req.content).toolFeedback);
    if (mode==='offline') throw new BridgeError('DISABLED','offline');
    return {text:'{"text":"记得呀，明天见"}'};
  }}});
  const bot=new Harness(config,{models,stickers:library,canReply:()=>allowed,profiles:{async get(){return '记得';}},
    output:{async send(reply){sent.push(reply);}}});
  t.after(()=>bot.stop());
  for (mode of ['revoke','revoke-text','revoke-room','offline','delete']) {
    allowed=true;
    config.tools.disabled=[];
    bot.receive({...message(mode),text:'还记得吗',sticker:undefined,attachments:[],mentionedBot:true});
    await bot.flush();
  }
  assert.deepEqual(sent.map(r=>[r.replyToId,r.sequence]),[
    ['revoke',1],['revoke',2],['revoke-text',1],['revoke-text',2],['revoke-room',1],
    ['offline',1],['offline',2],['delete',1],['delete',2],
  ]);
  for (const index of [1,3]) assert.deepEqual(sent[index].segments,[{type:'text',text:'记得呀，明天见'}]);
  assert.match(sent[6].segments[0].text,/模型暂时不可用/);
  assert.deepEqual(sent.at(-1).segments,[{type:'text',text:'记得呀，明天见'}]);
  assert.deepEqual(stages,Array(4).fill(['整理回复',undefined]));
  assert.deepEqual(fallback,[undefined,...Array(3).fill({name:'reply_sticker',data:{status:'no_sticker_available'}})]);
  assert.match(reviews.at(-1),/记得呀，明天见/);
  assert.equal(library.stats.delivered,0);
});

test('image follow-ups see fresh moods, a miss finishes in text and a disabled group gets no inventory',async t=>{
  const {library}=setup(t);
  const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
  const config=configSchema.parse({...defaults,persona:'测试',directWindowMs:0});
  const sent=[],requests=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if (req.role==='interest') return {text:JSON.stringify({reply:true,reason:'直接请求',imageQuery:{source:1,images:'all'}})};
    requests.push(req);
    if (req.tools?.some(t=>t.name==='reply_sticker')) return tool('reply_sticker',{mood:'吃瓜'});
    return {text:'{"text":"是只猫呀"}'};
  }}});
  const bot=new Harness(config,{models,stickers:library,async inspect(){
    await library.upload(await png(),'开心');
    return {status:'observed',basis:'猫'};
  },output:{async send(r){sent.push(r);}}});
  t.after(()=>bot.stop());
  for (const id of ['miss','denied']) {
    if (id==='denied') config.tools.byGroup[group]={deny:['reply_sticker']};
    bot.receive({...message(id),text:'看看图里是什么',sticker:undefined,mentionedBot:true});
    await bot.flush();
  }
  const turns=requests.map(r=>JSON.parse(r.content));
  assert.deepEqual(turns.map(r=>r.stickerMoods),[['开心'],undefined,undefined]);
  assert.equal(turns[0].imageDetail.basis,'猫');
  assert.equal(turns[1].toolFeedback.data.status,'no_sticker_available');
  assert.equal(turns[2].toolFeedback,undefined);
  assert.deepEqual(sent.map(r=>r.sequence),[1,2,1,2]);
  assert.equal(sent[1].segments[0].text,'是只猫呀');
  assert.deepEqual(library.stats,{offered:1,selected:1,matched:0,delivered:0});
});

test('missing sticker keeps the provided caption, allows silence in chat or answers a required request',async()=>{
  const policy=toolPolicy.parse({});
  for(const [explicit,text,expected] of [
    [false,'接个梗','接个梗'],[false,undefined,null],[true,undefined,'feedback'],
    [true,'','feedback'],[true,'   \r\n','feedback'],[true,'真的\r\n服了🤦‍♂️','真的 服了🤦‍♂️'],
  ]) {
    const triggers=[{...message('x'),explicit}],context={kind:'batch',triggers,stickerEnabled:true};
    const choice=mainTools.resolve(context,policy,'m').bind(tool('reply_sticker',{mood:'没找到',text}).toolCall);
    const result=await choice.invoke({groupId:group,triggers,signal:signal(),allowed:yes,host:{
      phase:'initial',turn:{context},stickers:{pick:async()=>undefined},send:()=>assert.fail('no sticker'),
    }});
    assert.deepEqual(result,expected==='feedback' ? {kind:'feedback',data:{status:'no_sticker_available'}} :
      expected===null ? {kind:'handled',outcome:'skipped'} :
      {kind:'deliver',segments:[{type:'text',text:expected}]});
  }
});

test('consecutive replies can both use stickers, with current moods only in the final turn',async t=>{
  const {library}=setup(t);
  const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
  const config=configSchema.parse({...defaults,persona:'测试',directWindowMs:0});
  const sent=[],requests=[];
  await library.upload(await png(),'开心');
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return {text:'{"reply":true,"reason":"直接请求"}'};
    requests.push(req);
    return tool('reply_sticker',{mood:'开心',text:'好耶'});
  }}});
  const bot=new Harness(config,{models,stickers:library,output:{async send(r){
    sent.push(r.segments.map(s=>s.type));return {id:'bot'+sent.length};
  }}});
  t.after(()=>bot.stop());
  for(const id of ['a','b','c']) {
    if (id==='c') await library.upload(await png('#c0ffee'),'瞪大眼睛 震惊');
    bot.receive({...message(id),text:'怎么样',sticker:undefined,attachments:[],mentionedBot:true});
    await bot.flush();
  }
  assert.deepEqual(sent,[['text','image'],['text','image'],['text','image']]);
  assert.deepEqual(requests.map(r=>JSON.parse(r.content).stickerMoods),[['开心'],['开心'],['开心','惊讶']]);
  assert.deepEqual(requests[0].tools,requests[1].tools);
  assert.deepEqual(requests[1].tools,requests[2].tools);
  assert.equal(library.list('global','开心').items[0].uses,3);
  assert.deepEqual(library.stats,{offered:3,selected:3,matched:3,delivered:3});
});

test('offline cleanup confirms just one inactive scope, rechecks access and preserves shared bytes',async t=>{
  const {library,files}=setup(t);
  const active=new Set([hash(group)]);
  const panel=new StickerControl(library,()=>Array.from(active,key=>({key})));
  const bytes=await png();
  library.learn(message('same'),bytes,approved('开心'),yes);
  library.learn(message('same',other),bytes,approved('秘密描述'),yes);
  await library.idle();
  const [entry]=panel.retained({}).entries;
  assert.equal(entry.scope,hash(other));
  assert.equal(entry.count,1);
  assert.deepEqual(Object.keys(entry).sort(),['count','scope','token']);
  assert.throws(()=>panel.list({scope:entry.scope}));
  const clear=panel.actions['sticker-clear-retained'];
  const body={scope:entry.scope,token:entry.token,confirmed:true};
  await assert.rejects(clear({...body,scope:'global'}));
  await assert.rejects(clear({...body,confirmed:false}));
  active.add(hash(other));
  await assert.rejects(clear(body));
  active.delete(hash(other));
  const stale=panel.retained({}).entries[0];
  library.learn(message('new',other),await png('#ffaa00'),approved('新标签'),yes);
  await library.idle();
  await assert.rejects(clear({...body,token:stale.token}));
  const latest=panel.retained({}).entries[0];
  assert.equal(latest.count,2);
  await clear({...body,token:latest.token});
  assert.deepEqual(panel.retained({}).entries,[]);
  assert.equal(files().length,1);
  assert.equal(library.list(hash(group)).items.length,1);
  await assert.rejects(clear({...body,token:latest.token}));
});

test('an import that reaches its deadline during transcoding cannot publish its result later',async t=>{
  const {library}=setup(t);
  const bytes=await png();
  const real=library.files.publish.bind(library.files);
  t.mock.timers.enable({apis:['Date'],now:1000});
  library.files.publish=(...args)=>{t.mock.timers.tick(1100);return real(...args);};
  await assert.rejects(library.upload(bytes,'test',2000),/导入超时/);
  assert.deepEqual(library.list('global').items,[]);
});

test('a group that regains read access interrupts the next retained cleanup batch',async t=>{
  const {library,files}=setup(t);
  const scope=hash(group);
  let active=false;
  const panel=new StickerControl(library,()=>active ? [{key:scope}] : []);
  for(let i=0;i<65;i++) {
    const bytes=await png({r:i,g:50,b:200,alpha:1});
    library.learn(message(String(i)),bytes,approved('惊讶'),yes);
    await library.idle();
  }
  const [entry]=panel.retained({}).entries;
  assert.equal(entry.count,65);
  const deleting=panel.actions['sticker-clear-retained']({scope,token:entry.token,confirmed:true});
  assert.deepEqual(panel.retained({}).entries,[]);
  active=true;
  await assert.rejects(deleting,/重新列出/);
  assert.equal(panel.list({scope}).items.length,1);
  assert.equal(files().length,1);
});

test('automatic intake requires a positive model decision and a usable scene, even for native stickers',async t=>{
  const {library,warnings}=setup(t);
  const bytes=await png();
  const {parseRecognition}=await import('../../bin/harness/recognition.js');
  const raw=[
    '〔表情包〕','表情包 无语 白猫捂脸',
    '{"summary":"表情包","sticker":null}',
    '{"summary":"小猫","sticker":{"reusable":true,"mood":"开心"}}',
    '{"summary":"普通照片","sticker":{"reusable":false,"mood":"开心","scene":"祝贺朋友拿奖"}}',
    '{"summary":"小猫","sticker":{"reusable":true,"mood":"开心","scene":"日常聊天"}}',
    '{"summary":"小猫","sticker":{"reusable":true,"mood":"开心","scene":"  "}}',
    '{"summary":"二维码截图","sticker":{"reusable":true,"mood":"开心","scene":"祝贺朋友拿奖"}}',
  ];
  assert.throws(()=>parseRecognition('{"summary":"猫","sticker":{"reusable":true,"mood":"开心","scene":"祝贺朋友拿奖"}'),
    {code:'INVALID_MODEL_OUTPUT'});
  for(const text of raw) {
    library.learn(message('same'),bytes,parseRecognition(text),yes);
    await library.idle();
    assert.equal(library.list(hash(group)).items.length,0);
  }
  library.learn(message('bad-file'),Buffer.from('invalid'),approved('开心'),yes);
  await library.idle();
  assert.deepEqual(warnings,[]);
  const result=parseRecognition(JSON.stringify(approved('开心','庆祝朋友通过考试','小猫撒花')));
  library.learn({...message('same'),sticker:undefined},bytes,result,yes);
  await library.idle();
  const [row]=library.list(hash(group)).items;
  assert.equal(row.seen,1);
  assert.equal(row.tags,'开心 · 庆祝朋友通过考试 · 小猫撒花');
  assert.equal((await library.pick(group,'庆祝',signal())).digest,row.digest);
});

test('one vision result supplies the caption and optional reuse decision, including after cache reload',async t=>{
  const {root,library}=setup(t);
  const bytes=await png();
  const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
  const config=configSchema.parse({...defaults,persona:'offline'});
  const calls=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    calls.push(req.role);
    assert.match(req.content,/reusable/);
    assert.match(req.content,/scene/);
    return {text:JSON.stringify(approved('大笑','遇到意外的笑话','猫咪笑得打滚'))};
  }}});
  const open=()=>new ImageCache(join(root,'vision'),config.imageCache,models,async()=>bytes);
  for(const id of ['first','later']) {
    const cache=open(),m=message(id);
    try {
      await cache.enrich(m,[{id:'one',url:'synthetic'}],signal(),undefined,()=>{},
        (data,result)=>library.learn(m,data,result,yes));
      assert.equal(m.attachments[0].description,'猫咪笑得打滚');
      assert.equal(cache.cachedSticker(group,bytes).sticker.scene,'遇到意外的笑话');
    } finally {cache.close();}
    await library.idle();
  }
  assert.deepEqual(calls,['vision']);
  assert.equal(library.list(hash(group)).items[0].seen,2);
});

test('identical pixels share the first original across grants, restarts and alternate raw hashes',async t=>{
  const {root,library,open,files}=setup(t);
  const bytes=await png();
  const webp=await sharp(bytes).webp({lossless:true}).toBuffer();
  const original=fingerprint(webp);
  library.learn(message('first'),webp,approved('开心'),yes);
  await library.idle();
  library.learn(message('variant',other),bytes,approved('大笑'),yes);
  await library.idle();
  assert.deepEqual(files(),[original+'.webp']);
  assert.deepEqual(readFileSync(join(root,'stickers',original+'.webp')),webp);
  assert.equal(await library.pick(group,'大笑',signal()),undefined);
  await library.close();
  const again=open();
  await again.upload(bytes,'庆祝');
  assert.equal(again.list('global').items[0].digest,original);
  assert.equal((await again.preview('global',original)).mime,'image/webp');
  assert.deepEqual((await again.pick(other,'大笑',signal())).data,webp);
  again.repeated(other,'unseen',bytes);
  assert.equal(again.list(hash(other)).items[0].uses,1);
  assert.equal(again.list(hash(group)).items[0].uses,0);
  again.delete(hash(group),original);
  again.delete('global',original);
  assert.deepEqual(files(),[original+'.webp']);
  again.delete(hash(other),original);
  assert.deepEqual(files(),[]);
  await again.upload(bytes,'开心');
  assert.deepEqual(files(),[fingerprint(bytes)+'.png']);
});

test('concurrent source variants deduplicate, different pixels of the same size stay separate',async t=>{
  const {library,files}=setup(t);
  const bytes=await png(),webp=await sharp(bytes).webp({lossless:true}).toBuffer();
  await Promise.all([library.upload(webp,'开心'),library.upload(bytes,'开心')]);
  assert.equal(files().length,1);
  const [row]=library.list('global').items;
  assert.deepEqual((await library.preview('global',row.digest)).bytes,row.format==='png'?bytes:webp);
  await library.upload(await png('#0044ab'),'开心');
  assert.equal(files().length,2);
});

test('animations compare every rendered frame and delay and pass through unchanged',async t=>{
  const {library,files}=setup(t);
  const gif=async (end,delay)=>sharp(Buffer.concat([Buffer.alloc(96),Buffer.alloc(96,end)]),
    {raw:{width:8,height:8,channels:3,pageHeight:4}}).gif({delay}).toBuffer();
  const first=await gif(255,[100,200]);
  const alternate=await sharp(first,{animated:true}).webp({lossless:true}).toBuffer();
  await library.upload(first,'大笑');
  await library.upload(alternate,'大笑');
  assert.deepEqual(files(),[fingerprint(first)+'.gif']);
  assert.deepEqual((await library.pick(group,'大笑',signal())).data,first);
  await library.upload(await gif(255,[200,100]),'大笑');
  await library.upload(await gif(0x88,[100,200]),'大笑');
  assert.equal(files().length,3);
});

test('a previous-format library is indexed in place and keeps counts, favorites and original bytes',async t=>{
  const {root,library,open,files}=setup(t);
  const bytes=await png(),digest=fingerprint(bytes);
  await library.upload(bytes,'开心');
  library.update('global',digest,'开心',true,true);
  (await library.pick(group,'开心',signal())).delivered();
  await library.close();
  const {openDatabase}=await import('../../bin/harness/sqlite.js');
  const db=openDatabase(join(root,'stickers.sqlite'));
  try {db.exec('DROP TABLE sticker_aliases; DROP TABLE sticker_files;');}
  finally {db.close();}
  const again=open();
  again.start();
  await again.upload(await sharp(bytes).webp({lossless:true}).toBuffer(),'新标签');
  const [row]=again.list('global').items;
  assert.deepEqual([row.favorite,row.uses,row.tags],[1,1,'开心']);
  assert.deepEqual(files(),[digest+'.png']);
  assert.deepEqual(readFileSync(join(root,'stickers',digest+'.png')),bytes);
});

test('named QQ labels cannot force saving, and repeats reuse an approved caption without a second vision call',async t=>{
  const {Controller}=await import('../../bin/admin/controller.js');
  const {translate}=await import('../../bin/plugin/qq/gateway.js');
  const root=mkdtempSync(join(tmpdir(),'pot-sticker-session-'));
  const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
  const config=configSchema.parse({...defaults,persona:'offline',directWindowMs:0});
  const ordinary=await png('#110000'),reaction=await png('#005500');
  const vision=[],gates=[],sent=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='vision'){
      vision.push(req.imageSha256);
      const value=req.imageSha256===fingerprint(reaction)
        ? approved('捂脸','朋友又讲了冷笑话','小猫捂脸') : {summary:'普通装饰图片'};
      return {text:JSON.stringify(value)};
    }
    assert.equal(req.role,'interest');
    gates.push(JSON.parse(req.content));
    return {text:'{"reply":false,"reason":"普通闲聊","interestScore":0}'};
  }}});
  const cache=new ImageCache(join(root,'images'),config.imageCache,models,
    async source=>source.id.startsWith('plain.') ? ordinary : reaction);
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('offline');});
  t.mock.method(QQGateway.prototype,'send',async reply=>{sent.push(reply);return {id:'repeat'};});
  const panel=new Controller(config,join(root,'admin.local.json'),models,true,'ws://127.0.0.1:6700',false,cache);
  t.after(async()=>{await panel.shutdown();cache.close();rmSync(root,{recursive:true,force:true});});
  await panel.action('qq-connect',{appId:'123',appSecret:'local-test-only'});
  await panel.action('qq-access',{groups:['G'],friends:[],gateGroups:[]});
  await panel.action('send-mode',{enabled:true});
  const push=(id,user)=>{
    const ext=Buffer.from(JSON.stringify({text:'[捂脸]'})).toString('base64');
    const event=translate('123','GROUP_MESSAGE_CREATE',{id,group_openid:'G',author:{member_openid:user},
      timestamp:new Date().toISOString(),content:'<faceType=3,faceId="44",ext="'+ext+'">',
      attachments:[{content_type:'image/png',url:'https://multimedia.nt.qq.com.cn/download?rkey='+id}]});
    hooks.receive(event.peer,event.message,event.images,event.sender);
  };
  const flush=async()=>{await panel.live.flush();await panel.chat.stickers.idle();};
  const rows=()=>panel.stickers.list({scope:hash(group)}).items;
  push('plain','a');
  await flush();
  assert.deepEqual(rows(),[]);
  assert.equal(gates[0].messages.at(-1).attachments[0].description,'普通装饰图片');
  push('first','a');
  await flush();
  assert.equal(rows().length,1);
  assert.equal(rows()[0].digest,fingerprint(reaction));
  push('again','b');
  push('more','c');
  await flush();
  assert.deepEqual(vision,[fingerprint(ordinary),fingerprint(reaction)]);
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].segments,[{type:'image',data:reaction}]);
  assert.equal(rows()[0].seen,3);
  assert.equal(rows()[0].uses,1);
});

test('original JPEG, GIF and WebP are kept byte-for-byte and served with the correct media type',async t=>{
  const {library,root}=setup(t);
  const source=await png();
  for (const [format,bytes] of [
    ['jpeg',await sharp(source).jpeg().withExif({IFD0:{ImageDescription:'test'}}).toBuffer()],
    ['gif',await sharp(await png('#aa3322')).gif().toBuffer()],
    ['webp',await sharp(await png('#113344')).webp().toBuffer()],
  ]){
    const tags='fixture'+format;
    await library.upload(bytes,tags);
    const [row]=library.list('global',tags).items;
    assert.equal(row.format,format);
    assert.equal(row.digest,fingerprint(bytes));
    assert.deepEqual(readFileSync(join(root,'stickers',row.digest+'.'+format)),bytes);
    const preview=await library.preview('global',row.digest);
    assert.equal(preview.mime,'image/'+format);
    assert.deepEqual(preview.bytes,bytes);
    assert.deepEqual(await forDelivery(await inspectSticker(bytes)),bytes);
  }
});

test('emoji and mixed labels stay searchable and editable while invisible or generic labels cannot be added',async t=>{
  const {library,files}=setup(t);
  const panel=new StickerControl(library,()=>[]);
  const data=(await png()).toString('base64');
  const upload=tags=>panel.actions['sticker-import']({data,tags});
  for (const tags of ['表情包','梗图 meme','\u200d','😂\u202e','\u0000','！']) await assert.rejects(upload(tags));
  assert.deepEqual(library.list('global').items,[]);
  const tags='🐈‍⬛🤷‍♀️';
  await upload(tags);
  const row=library.list('global').items[0];
  const update=(tags,favorite=true)=>panel.actions['sticker-update']({
    scope:'global',digest:row.digest,tags,enabled:true,favorite,
  });
  const found=async mood=>(await library.pick(group,mood,signal()))?.digest;
  assert.equal(await found('🐈‍⬛'),row.digest);
  update(tags);
  assert.equal(library.list('global').items[0].favorite,1);
  for(const value of ['\u202e','表情包','开心\u0000']) assert.throws(()=>update(value));
  assert.equal(await found('🤷‍♀️'),row.digest);
  update('一只可爱的小猫 cat笑死 不喜欢 哭笑不得 book');
  for (const term of ['猫','CAT','大笑','不喜欢','哭笑不得']) assert.equal(await found(term),row.digest,term);
  for (const term of ['喜欢','抱抱','委屈','收到','哭','可乐']) assert.equal(await found(term),undefined,term);
  update('OK啦');
  assert.equal(await found('收到'),row.digest);
  assert.equal(files().length,1);
});

test('a legacy sticker reindexes in place and an empty placeholder can be disabled or retagged',async t=>{
  const {openDatabase}=await import('../../bin/harness/sqlite.js');
  const {library,root,open}=setup(t);
  const bytes=await png(),digest=fingerprint(bytes);
  await library.upload(bytes,'猫咪');
  const old=await png('#77aa22');
  await library.upload(old,'旧标签');
  (await library.pick(group,'猫咪',signal())).delivered();
  await library.close();
  const db=openDatabase(join(root,'stickers.sqlite'));
  try {
    db.exec('DELETE FROM terms; PRAGMA user_version=0;');
    db.prepare('UPDATE stickers SET tags=? WHERE digest=?').run('表情包',fingerprint(old));
  } finally {db.close();}
  const again=open();
  again.start();
  await again.idle();
  assert.equal((await again.pick(group,'猫',signal())).digest,digest);
  assert.equal(again.list('global','猫咪').items[0].uses,1);
  const legacy=again.list('global','表情包').items[0];
  assert.equal(legacy.needsTags,true);
  again.update('global',legacy.digest,legacy.tags,false,false);
  assert.equal(again.list('global','表情包').items[0].enabled,0);
  again.update('global',legacy.digest,'❤️‍🔥',true,true);
  assert.equal((await again.pick(group,'❤️‍🔥',signal())).digest,legacy.digest);
});

test('compound emoji is allowed in sticker arguments but directional control characters stay forbidden',async()=>{
  const triggers=[message('emoji')];
  const context={kind:'direct',triggers,stickerEnabled:true};
  const tools=mainTools.resolve(context,toolPolicy.parse({}),'m');
  const bind=(mood,text)=>tools.bind(tool('reply_sticker',{mood,text}).toolCall);
  for(const bad of ['\u0000','\u202e','\u200b','\u2067']) {
    assert.throws(()=>bind('开心'+bad,'好耶'),{code:'INVALID_MAIN_SCHEMA'});
    assert.throws(()=>bind('开心','好耶'+bad),{code:'INVALID_MAIN_SCHEMA'});
  }
  const sent=[];
  const result=await bind('🤦‍♂️','看我😮‍💨').invoke({groupId:group,triggers,signal:signal(),allowed:yes,host:{
    phase:'initial',turn:{context},stickers:{async pick(room,mood){
      assert.equal(mood,'🤦‍♂️');
      return {valid:yes,delivered(){},data:await png(),digest:'a'.repeat(64),description:'捂脸'};
    }}, send:async segments=>sent.push(segments),
  }});
  assert.equal(result.outcome,'replied');
  assert.deepEqual(sent[0].map(s=>s.type),['text','image']);
  assert.equal(sent[0][0].text,'看我😮‍💨');
});

test('a sticker disabled during Main yields one natural text answer without another tool or receipt',async t=>{
  const {library}=setup(t);
  const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
  const config=configSchema.parse({...defaults,persona:'测试',directWindowMs:0});
  const sent=[],requests=[];
  await library.upload(await png(),'开心');
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return {text:'{"reply":true,"reason":"直接请求"}'};
    requests.push(req);
    if(requests.length===1){
      const [row]=library.list('global').items;
      library.update('global',row.digest,row.tags,false,false);
      return tool('reply_sticker',{mood:'开心',text:''});
    }
    return {text:'{"text":"当然去呀"}'};
  }}});
  const bot=new Harness(config,{models,stickers:library,output:{async send(r){sent.push(r);}}});
  t.after(()=>bot.stop());
  bot.receive({...message('ask'),text:'明天去春游吗',sticker:undefined,attachments:[],mentionedBot:true});
  await bot.flush();
  assert.equal(requests.length,2);
  assert.ok(requests[0].tools.some(s=>s.name==='reply_sticker'));
  assert.equal(requests[1].tools,undefined);
  assert.deepEqual(JSON.parse(requests[1].content).toolFeedback,
    {name:'reply_sticker',data:{status:'no_sticker_available'}});
  assert.deepEqual(sent.map(r=>r.segments),[[{type:'text',text:'当然去呀'}]]);
  assert.equal(library.list('global').items[0].uses,0);
  assert.deepEqual(library.stats,{offered:1,selected:1,matched:0,delivered:0});
});

test('sticker text fallback cannot replace explicit captions or bypass argument and control validation',async()=>{
  const triggers=[message('mixed')],context={kind:'batch',triggers,stickerEnabled:true};
  const tools=mainTools.resolve(context,toolPolicy.parse({}),'m');
  const bind=(args,block)=>tools.bind({name:'reply_sticker',arguments:args,accompanyingText:block});
  assert.throws(()=>bind({text:'hi'},'{"mood":"开心"}'),{code:'INVALID_MAIN_SCHEMA'});
  assert.throws(()=>bind({mood:'开心',groupId:other},'hi'),{code:'INVALID_MAIN_SCHEMA'});
  const invoke=(text,block)=>bind({mood:'开心',text},block).invoke({groupId:group,triggers,signal:signal(),
    allowed:yes,host:{phase:'initial',turn:{context},stickers:{pick:async()=>undefined}}});
  assert.equal((await invoke('原配文','多余正文')).segments[0].text,'原配文');
  assert.equal((await invoke('','{"text":"好耶"}')).segments[0].text,'好耶');
  for (const block of ['\u202e反向文字','长'.repeat(61),'{"text":"不要发","draw":{}}','{"request":{}}'])
    assert.deepEqual(await invoke(undefined,block),{kind:'handled',outcome:'skipped'});
});

test('a stale sticker or rejected upload can fall back, an uncertain send or revoked tool is never replayed',async()=>{
  const triggers=[message('review')],context={kind:'direct',triggers,stickerEnabled:true};
  const tools=mainTools.resolve(context,toolPolicy.parse({}),'m');
  const trySend=async cause=>{
    let active=true, valid=true;
    const choice={data:Buffer.from('fixture'),description:'开心',digest:'a'.repeat(64),
      valid:()=>valid,delivered:()=>assert.fail('not delivered')};
    const bound=tools.bind(tool('reply_sticker',{mood:'开心',text:'好耶'}).toolCall);
    return bound.invoke({groupId:group,triggers,signal:signal(),allowed:yes,host:{
      phase:'initial',turn:{context},active:()=>active,stickers:{pick:async()=>choice},
      send:async(segments,abort,sequence,reference,beforeDelivery)=>{
        active=cause!=='revoked';
        valid=cause!=='expired';
        beforeDelivery();
        if (cause==='upload') throw new ImageUploadRejected();
        if (cause==='message') throw new BridgeError('QQ_SEND_850019','rejected');
        throw new Error('transport uncertain');
      },
    }});
  };
  assert.deepEqual(await trySend('expired'),{kind:'deliver',segments:[{type:'text',text:'好耶'}]});
  assert.deepEqual(await trySend('upload'),{kind:'deliver',segments:[{type:'text',text:'好耶'}]});
  await assert.rejects(trySend('message'),{code:'QQ_SEND_850019'});
  await assert.rejects(trySend('revoked'),{code:'QQ_DENIED'});
  await assert.rejects(trySend('sent'),/transport uncertain/);
});

test('an invalid picture is silent and genuine file errors stay observable after the warning interval',async t=>{
  const {library,root,warnings,advance}=setup(t);
  library.learn(message('bad'),Buffer.from('not-a-picture'),approved('开心'),yes);
  await library.idle();
  assert.equal(warnings.length,0);
  const bytes=await png();
  await library.upload(bytes,'开心');
  rmSync(join(root,'stickers',fingerprint(bytes)+'.png'));
  for(const ms of [0,100,60000]){
    advance(ms);
    assert.equal(await library.pick(group,'开心',signal()),undefined);
  }
  assert.equal(warnings.length,2);
});
