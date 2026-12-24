import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ImageCache } from '../../bin/admin/images.js';
import { AdminEvents } from '../../bin/admin/events.js';
import { ModelContexts } from '../../bin/admin/model-contexts.js';
import { readImage, fingerprint } from '../../bin/bridge/image-file.js';
import { mediaMaxAge } from '../../bin/bridge/protocol.js';
import { configSchema, messageSchema } from '../../bin/harness/contracts.js';
import { loadConfig } from '../../bin/harness/config.js';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { InMemoryMessages } from '../../bin/harness/services.js';

const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
const week=7*24*60*60*1000;
const png=Buffer.from('89504e470d0a1a0a00000000','hex');
const groupId='qq:123:group:room';
function workspace(t) {
  const root=mkdtempSync(join(tmpdir(),'pot-media-cache-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  return root;
}
function msg(id,text='原文',attachments=[]) {
  return messageSchema.parse({groupId,id,userId:'speaker',timestamp:Date.now(),text,attachments});
}
const photo={kind:'image',id:'blob',description:'蓝色外套'};

test('originals, recognition results and sidecars expire at exactly seven days, reads do not prolong them',async t=>{
  const dir=workspace(t);
  const limits={...config.imageCache,hours:720};
  assert.equal(mediaMaxAge,week);
  assert.equal(configSchema.parse({...config,imageCache:limits}).imageCache.hours,168);
  const cache=new ImageCache(dir,limits,{ready:true,async describeImage(){return {summary:'蓝色外套',samples:1};}},
    async()=>png);
  t.after(()=>cache.close());
  const message=msg('first','照片',[photo]);
  const signal=new AbortController().signal;
  const sources=[{id:'blob',url:'https://example.org'}];
  await cache.enrich(message,sources,signal,undefined,()=>{});
  const digest=fingerprint(png);
  assert.equal(cache.snapshot().hours,168);
  assert.equal(readdirSync(dir).length,2);
  t.mock.timers.tick(week-1);
  assert.deepEqual((await cache.read(digest)).bytes,png);
  assert.equal(cache.cachedDrawing(groupId,png),'蓝色外套');
  t.mock.timers.tick(1);
  assert.deepEqual(readdirSync(dir),[]);
  assert.equal(cache.snapshot().files,0);
  assert.equal(cache.snapshot().contexts.length,0);
  assert.equal(cache.cachedDrawing(groupId,png),undefined);
  await assert.rejects(cache.read(digest));
  assert.equal(await cache.original(message,'blob',sources,signal),undefined);
});

test('startup removes only stale managed cache files and still honors a shorter limit',async t=>{
  const dir=workspace(t), digest=fingerprint(png);
  const stale=join(dir,digest+'.bin');
  const orphan=join(dir,'a'.repeat(64)+'.json');
  for(const path of [stale,orphan,join(dir,'unrelated.md')]){
    writeFileSync(path,png);
    const past=new Date(Date.now()-week-1000);
    utimesSync(path,past,past);
  }
  await assert.rejects(readImage(dir,digest),{code:'IMAGE_UNAVAILABLE'});
  const cache=new ImageCache(dir,{...config.imageCache,hours:2},{});
  t.after(()=>cache.close());
  assert.deepEqual(readdirSync(dir),['unrelated.md']);
  await cache.rememberDrawing(png);
  t.mock.timers.tick(7200000);
  assert.deepEqual(readdirSync(dir),['unrelated.md']);
});

test('a late recognition cannot repopulate expired metadata or the original',async t=>{
  const dir=workspace(t);
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const cache=new ImageCache(dir,config.imageCache,{ready:true,async describeImage(){
    started.resolve();await release.promise;
    return {summary:'late',samples:1};
  }},async()=>png);
  t.after(()=>cache.close());
  const message=msg('old','that',[{...photo,description:undefined}]);
  const work=cache.enrich(message,[{id:'blob',url:'local'}],new AbortController().signal,undefined,()=>{});
  await started.promise;
  t.mock.timers.tick(week);
  release.resolve();
  await work;
  assert.equal(message.attachments[0].description,undefined);
  assert.deepEqual(readdirSync(dir),[]);
  assert.equal(cache.cachedDrawing(groupId,png),undefined);
});

test('media expiry survives snapshot restoration, preserves text and strips file, image and audio references',async t=>{
  const dir=workspace(t),memory=new InMemoryMessages(),store=new ModelContexts(dir,30);
  const first=msg('m1','保留这段文字',[photo,{id:'fileid',kind:'file'},{id:'soundid',kind:'record'}]);
  memory.append(first);
  const history=store.open(groupId,'interest');
  history.append(first);
  const events=new AdminEvents();
  events.record('live','user','保留这段文字','',[{digest:fingerprint(png),summary:'蓝色外套'}]);
  t.mock.timers.tick(week-1000);
  const next=msg('m2','新文字');
  history.append(next);
  await store.flush();
  const disk=new ModelContexts(dir,30);
  const restored=disk.open(groupId,'interest');
  assert.match(restored.snapshot().rows[0],/soundid/);
  t.mock.timers.tick(1000);
  await disk.writing;
  events.expireMedia();
  assert.equal(events.entries.live[0].images,undefined);
  assert.deepEqual(memory.get(groupId,first.id).attachments,[]);
  for(const h of [history,restored,new ModelContexts(dir,30).open(groupId,'interest')]){
    const text=h.snapshot().rows.join(' ');
    assert.match(text,/保留这段文字/);
    assert.match(text,/新文字/);
    assert.doesNotMatch(text,/fileid|soundid|蓝色外套|blob/);
  }
});

test('compaction does not make external media summaries permanent or discard ordinary conversation text',t=>{
  workspace(t);
  const history=new GateHistory();
  const first=msg('first','保留原文',[photo]);
  history.append(first);
  history.prepare('gate','batch',[first],4096,100).record({input:3900,output:5});
  const second=msg('next','继续');
  history.append(second);
  const plan=history.prepare('gate','batch',[second],4096,100);
  assert.match(plan.compaction.source,/蓝色外套/);
  const view=plan.compaction.refine('保留原文，图片为蓝色外套');
  assert.doesNotMatch(view,/fallback|until/);
  const restored=new GateHistory('interest',history.snapshot());
  t.mock.timers.tick(week);
  const latest=msg('last','最后一句');
  restored.append(latest);
  const after=restored.prepare('gate','batch',[latest],4096,100);
  assert.match(after.content,/保留原文/);
  assert.doesNotMatch(after.content,/蓝色外套/);
});

test('abandoned cache writes expire without new traffic and a new original keeps its paired metadata',async t=>{
  const dir=workspace(t),digest=fingerprint(png);
  const orphan='c'.repeat(64)+'.json';
  const abandoned='b'.repeat(64)+'.bin.12345678-1234-4123-8123-123456789abc.tmp';
  const paired=digest+'.json';
  for (const file of [orphan,abandoned,paired]){
    const path=join(dir,file);
    writeFileSync(path,'{}');
    const at=new Date(Date.now()-week+500);
    utimesSync(path,at,at);
  }
  const cache=new ImageCache(dir,config.imageCache,{});
  t.after(()=>cache.close());
  await cache.rememberDrawing(png);
  t.mock.timers.tick(510);
  assert.deepEqual(readdirSync(dir).sort(),[digest+'.bin',paired]);
});
