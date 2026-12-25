import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ImageCache } from '../../bin/admin/images.js';
import { StickerLibrary } from '../../bin/harness/stickers/library.js';
import { forDelivery, normalizeSticker } from '../../bin/harness/stickers/files.js';
import { unusedMs } from '../../bin/harness/stickers/index-store.js';
import { hash } from '../../bin/shared/storage.js';
import { fingerprint } from '../../bin/shared/media.js';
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
function setup(t,cooldown=60000) {
  const root=mkdtempSync(join(tmpdir(),'pot-sticker-'));
  let time=Date.now();
  const warnings=[];
  const handles=[];
  const open=()=>{
    const library=new StickerLibrary(root,()=>{},()=>warnings.push(true),cooldown,()=>time);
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
const yes=()=>true;
const signal=()=>AbortSignal.timeout(5000);

test('canonical static pixels deduplicate across lossless containers, animation keeps every frame',async()=>{
  const bytes=await png();
  const webp=await sharp(bytes).webp({lossless:true}).toBuffer();
  const a=await normalizeSticker(bytes),b=await normalizeSticker(webp);
  assert.equal(a.digest,b.digest);
  assert.equal(a.format,'png');
  assert.equal(a.digest,fingerprint(a.data));
  const gif=await sharp(Buffer.concat([Buffer.alloc(96),Buffer.alloc(96,255)]),
    {raw:{width:8,height:8,channels:3,pageHeight:4}}).gif({delay:[100,200]}).toBuffer();
  const anim=await normalizeSticker(gif);
  assert.equal(anim.format,'webp');
  assert.equal((await sharp(anim.data).metadata()).pages,2);
  const sent=await forDelivery(anim);
  assert.equal(sent.subarray(0,3).toString(),'GIF');
  assert.equal((await sharp(sent).metadata()).pages,2);
  await assert.rejects(normalizeSticker(Buffer.from('not a picture')));
});

test('one file survives restart and unrelated cache removal, usage expires independently per grant',async t=>{
  const {library,root,open,files,advance}=setup(t);
  const bytes=await png();
  const cache=new ImageCache(join(root,'qq-images'),{hours:168,maxFiles:10,maxMiB:32},
    {ready:true,async describeImage(){return {summary:'白猫捂脸 无语'};}},async()=>bytes);
  const incoming=message('one');
  await cache.enrich(incoming,[{id:'one',url:'synthetic'}],signal(),undefined,()=>{},
    (original,summary)=>library.learn(incoming,original,summary,yes));
  assert.equal(readdirSync(join(root,'qq-images')).some(f=>f.endsWith('.bin')),true);
  cache.close();
  library.learn(message('two'),bytes,'白猫捂脸 无语',yes);
  library.learn(message('three',other),bytes,'生气',yes);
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
  assert.equal(live.available(group),false);
  assert.equal(live.list(hash(group)).items[0].uses,1);
  assert.equal(live.list(hash(group)).items[0].week,1);
  advance(10*day-1);
  assert.equal(live.list(hash(group)).items[0].week,0);
  await live.preview(hash(other),row.digest);
  live.learn(message('four',other),bytes,'生气',yes);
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

test('a repeat confirmed before ingestion completes counts once and a later caption keeps its usage',async t=>{
  const {library}=setup(t);
  const bytes=await png();
  library.learn(message('native'),bytes,'',yes);
  library.repeated(group,'native');
  library.repeated(group,'unknown');
  await library.idle();
  library.learn(message('native'),bytes,'表情包 大笑',yes);
  await library.idle();
  const [row]=library.list(hash(group)).items;
  assert.equal(row.uses,1);
  assert.equal(row.seen,1);
  assert.equal(row.tags,'表情包 大笑');
  assert.ok(row.lastUsed);
});

test('imports share storage without inheriting group tags, edits and disabled state are isolated',async t=>{
  const {library,files,advance}=setup(t);
  const bytes=await png();
  await Promise.all([library.upload(bytes,'开心'),library.upload(bytes,'开心')]);
  library.learn(message('a'),bytes,'嫌弃',yes);
  await library.idle();
  assert.equal(files().length,1);
  const [row]=library.list('global').items;
  assert.equal(library.list('global').items.length,1);
  assert.equal((await library.pick(other,'开心',signal())).digest,row.digest);
  assert.equal(await library.pick(other,'嫌弃',signal()),undefined);
  library.update('global',row.digest,'鼓掌',true,false);
  assert.equal(library.available(other),false);
  assert.equal((await library.pick(group,'无语',signal())).description,'嫌弃');
  library.delete(hash(group),row.digest);
  assert.equal(files().length,1);
  advance(unusedMs);
  await library.prune();
  assert.equal(files().length,0);
});

test('learning excludes ordinary photos, private chats and quoted content; a withdrawn source loses its grant',async t=>{
  const {library}=setup(t);
  const bytes=await png();
  for(const m of [{...message('1'),sticker:false},message('2','qq:123:friend:F'),
    {...message('3'),replyToId:'other'}, {...message('4'),isSelf:true}])
    library.learn(m,bytes,'白猫',yes);
  library.learn(message('5'),bytes,'二维码截图',yes);
  library.learn(message('6'),bytes,'鼓掌',()=>false);
  library.learn(message('7'),bytes,'鼓掌',yes);
  library.withdraw(group,'7');
  await library.idle();
  assert.equal(library.available(group),false);
  for (const id of ['a','b']) library.learn({...message(id),sticker:false},bytes,'表情包：猫咪鼓掌',yes);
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
  for(const state of [{followUp:true},{scheduled:true},{stickerEnabled:false}])
    assert.equal(resolve(state).has('reply_sticker'),false);
  const bound=resolve().bind({name:'reply_sticker',arguments:{mood:'开心'}});
  policy.byGroup[group]={deny:['reply_sticker']};
  assert.equal(bound.active(),false);
});
