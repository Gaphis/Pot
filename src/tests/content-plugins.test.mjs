import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { InputError } from '../../bin/shared/errors.js';
import { ImageCache } from '../../bin/admin/images.js';
import { ContentSettings } from '../../bin/admin/content-settings.js';
import { ContentRegistry } from '../../bin/harness/content/registry.js';
import { defaults } from '../../bin/harness/content/config.js';
import { IdleCache,hour } from '../../bin/shared/idle-cache.js';
import { fingerprint } from '../../bin/shared/media.js';
import { SessionDocuments } from '../../bin/harness/documents/store.js';
import { WebAgent } from '../../bin/harness/web.js';
import { QuoteIndex } from '../../bin/plugin/qq/references.js';
import { ReplyTargets } from '../../bin/plugin/qq/codec/targets.js';

const bytes=Buffer.from('89504e470d0a1a0a00000000','hex');
const digest=fingerprint(bytes),limits={hours:168,maxMiB:32};
const signal=()=>new AbortController().signal;
const message=(groupId='qq:a:group:one')=>({groupId,id:'request',userId:'user',attachments:[{id:'img',kind:'image'}]});
const vision={roleReady:()=>false,ready:false};
function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'pot-plugin-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  return dir;
}
async function enrich(cache,group) {
  const m=message(group);
  await cache.enrich(m,[{id:'img',url:'signed-private-location'}],signal(),'internal-label',()=>{});
  return m;
}
function inspect(cache,m,question='文字') {
  return cache.detail(m,{action:'inspect',message:m,query:{question,position:'all',intent:'text'},
    selected:[{index:1,asset:m.attachments[0]}]},signal(),()=>{});
}
function serviceConfig(endpoint) {
  return {...defaults,providers:{...defaults.providers,http:{plugin:'http-vision',options:{endpoint,tasks:['image','detail']}}},
    resolvers:{...defaults.resolvers,image:'http',detail:'http'}};
}

test('idle expiry is independent of entry count and peeks, renews hits and observes shorter live policies',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100});
  const removed=[];
  const cache=new IdleCache(100,(id)=>removed.push(id));
  for (let i=0;i<4100;i++) cache.set(i,i);
  t.mock.timers.tick(99);
  assert.equal(cache.get(0),0);
  assert.equal(cache.peek(1),1);
  assert.equal(cache.size,4100);
  t.mock.timers.tick(1);
  assert.equal(removed.length,4099);
  assert.equal(cache.size,1);
  t.mock.timers.tick(50);
  cache.setTime(50);
  assert.equal(removed.at(-1),0);
  assert.equal(cache.size,0);
  cache.setTime(365*24*hour);
  cache.set('year',1);
  t.mock.timers.tick(31*24*hour);
  assert.equal(cache.peek('year'),1);
  cache.clear();
});

test('quote reuse survives busy groups while reply authorization remains a fixed one hour',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100});
  const quotes=new QuoteIndex(),targets=new ReplyTargets();
  const m=message();
  const reply={groupId:m.groupId,replyToId:m.id,sourceIds:[m.id]};
  targets.observe(m,{});
  for (let i=0;i<2100;i++) {
    quotes.remember(m.groupId,'r'+i,'msg'+i);
    targets.observe({...m,id:'m'+i},{});
  }
  const lookup=()=>{
    const current=message();
    quotes.route(current,{parent:'r0'});
    return current.replyToId;
  };
  t.mock.timers.tick(hour-1);
  assert.equal(targets.forReply(reply).member('sender'),'user');
  t.mock.timers.tick(1);
  assert.throws(()=>targets.forReply(reply).member('sender'),{code:'QQ_DENIED'});
  assert.equal(lookup(),'msg0');
  t.mock.timers.tick(7*24*hour-1);
  assert.equal(lookup(),'msg0');
  t.mock.timers.tick(7*24*hour);
  assert.equal(lookup(),undefined);
});

test('real local HTTP vision works with offline Pi, shares results across providers, scopes detail and sends no handles',async t=>{
  const dir=temp(t),requests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const data=JSON.parse(Buffer.concat(chunks));
    requests.push(data);
    res.end(JSON.stringify(data.task==='image'?{summary:'一只小猫'}:{items:[{status:'observed',basis:'蓝色'}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const config=serviceConfig('http://127.0.0.1:'+server.address().port+'/recognize');
  const registry=new ContentRegistry(vision,config);
  const cache=new ImageCache(dir,limits,registry,async()=>bytes);
  t.after(()=>cache.close());
  const m=await enrich(cache);
  assert.equal(m.attachments[0].description,'一只小猫');
  assert.equal(cache.detailReady(),true);
  assert.equal((await inspect(cache,m)).basis,'蓝色');
  const second=await enrich(cache,'qq:a:group:two');
  assert.equal((await inspect(cache,second)).status,'observed');
  assert.deepEqual(requests.map(r=>r.task),['image','detail','detail']);
  assert.deepEqual(requests[0].images,[{mediaType:'image/png',base64:bytes.toString('base64')}]);
  assert.doesNotMatch(JSON.stringify(requests),/qq:a|signed-private|internal-label|request|digest/);
  registry.prepare(defaults)();
  assert.equal(cache.detailReady(),false);
  assert.equal((await enrich(cache)).attachments[0].description,'一只小猫');
  assert.equal((await inspect(cache,m)).basis,'蓝色');
  assert.equal(cache.snapshot().detailHits,1);
  const saved=JSON.parse(readFileSync(join(dir,digest+'.json')));
  assert.equal(saved.version,'original/v2');
  assert.ok(saved.lastUsed>0);
  assert.doesNotMatch(JSON.stringify(saved),/http|qq:a|signed-private|internal-label/);
});

test('a hot switch isolates in-flight requests without leaking late results or invalidating completed captions',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const slow={id:'slow',create:()=>({image:{ready:()=>true,async describe(){
    started.resolve();await release.promise;return {summary:'原服务'};
  }}})};
  const fast={id:'fast',create:()=>({image:{ready:()=>true,async describe(){return {summary:'新服务'};}}})};
  const config={providers:{a:{plugin:'slow'},b:{plugin:'fast'}},
    resolvers:{image:'a',detail:null,document:null,card:null}};
  const registry=new ContentRegistry(vision,config,[slow,fast]);
  const cache=new ImageCache(temp(t),limits,registry,async()=>bytes);
  t.after(()=>cache.close());
  const late=enrich(cache);
  await started.promise;
  registry.prepare({...config,resolvers:{...config.resolvers,image:'b'}})();
  assert.equal((await enrich(cache)).attachments[0].description,'新服务');
  release.resolve();
  assert.equal((await late).attachments[0].description,'原服务');
  assert.equal(cache.cachedDrawing('qq:a:group:one',bytes),'新服务');
  registry.prepare(config)();
  assert.equal((await enrich(cache)).attachments[0].description,'新服务');
  registry.prepare({...config,resolvers:{...config.resolvers,image:null}})();
  assert.match((await enrich(cache)).attachments[0].description,/不支持/);
});

test('legacy v2 sidecars renew across restarts without originals, expire when idle and never extend a scoped caption',async t=>{
  const dir=temp(t),path=join(dir,digest+'.json'),start=Date.now();
  t.mock.timers.enable({apis:['Date','setTimeout'],now:start});
  writeFileSync(path,JSON.stringify({version:JSON.stringify(['original/v2','previous','old-model']),summary:'旧摘要',digest}));
  const registry=new ContentRegistry(vision,{...defaults,cacheHours:{image:2}});
  const cache=new ImageCache(dir,limits,registry);
  const drawing=message();
  drawing.isSelf=true;
  drawing.attachments[0].description='仅本群可见';
  await cache.bindDrawing(drawing,bytes);
  t.mock.timers.tick(hour);
  assert.equal(cache.cachedDrawing('other',bytes),'旧摘要');
  assert.equal(cache.cachedDrawing(drawing.groupId,bytes),'仅本群可见');
  cache.close();
  const data=JSON.parse(readFileSync(path));
  assert.equal(data.lastUsed,start+hour);
  assert.equal(data.version,'original/v2');
  const next=new ImageCache(dir,limits,registry);
  t.after(()=>next.close());
  t.mock.timers.tick(hour);
  assert.equal(next.snapshot().summaries,1);
  t.mock.timers.tick(hour);
  assert.equal(next.snapshot().summaries,0);
  assert.deepEqual(readdirSync(dir),[digest+'.bin']);
  assert.equal(next.cachedDrawing('other',bytes),undefined);
});

test('detail expiry is driven by hits, group and query, and a shorter live cache time prunes immediately',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  let calls=0;
  const registry=new ContentRegistry({ready:true,async describeImage(){return {summary:'花'};},
    async inspectImage(){return {status:'observed',basis:String(++calls)};}},{...defaults,cacheHours:{detail:2}});
  const cache=new ImageCache(temp(t),limits,registry,async()=>bytes);
  t.after(()=>cache.close());
  const m=await enrich(cache);
  assert.equal((await inspect(cache,m)).basis,'1');
  t.mock.timers.tick(hour);
  assert.equal((await inspect(cache,m)).basis,'1');
  assert.equal((await inspect(cache,m,'颜色')).basis,'2');
  t.mock.timers.tick(hour);
  assert.equal(cache.snapshot().details,2);
  registry.prepare({...defaults,cacheHours:{detail:1}})();
  assert.equal(cache.snapshot().details,0);
  assert.equal((await inspect(cache,m)).basis,'3');
});

test('cold start isolates retired and malformed content services without changing saved routes',t=>{
  const file=join(temp(t),'content.local.json');
  const raw=structuredClone(defaults);
  raw.providers.retired={plugin:'removed',options:{value:'private-value'}};
  raw.providers.bad={plugin:'http-vision',options:{endpoint:'file:///private-value'}};
  raw.providers.broken={plugin:42};
  raw.resolvers.image='bad';
  writeFileSync(file,JSON.stringify(raw));
  const settings=new ContentSettings(file,vision);
  const view=settings.snapshot();
  assert.match(view.warning,/retired/);
  assert.doesNotMatch(JSON.stringify(view),/private-value/);
  assert.equal(settings.registry.get('image'),undefined);
  assert.ok(settings.registry.get('document'));
  assert.ok(settings.registry.sender('image'));
  const {version,resolvers,cacheHours}=view;
  assert.throws(()=>settings.save({version,resolvers,cacheHours}),{constructor:InputError,message:view.warning});
  assert.equal(readFileSync(file,'utf8'),JSON.stringify(raw));
  writeFileSync(file,JSON.stringify(defaults));
  settings.reload();
  assert.equal(settings.snapshot().warning,'');
});

test('content services release replaced and discarded instances once, including failed preparation',async()=>{
  const closed=[];
  const plugin={id:'fixture',create:({value})=>({card:async()=>undefined,close:async()=>closed.push(value)})};
  const config=value=>({providers:{a:{plugin:'fixture',options:{value}}},
    resolvers:{image:null,detail:null,document:null,card:'a'}});
  const registry=new ContentRegistry(vision,config(1),[plugin]);
  registry.prepare(config(1))();
  const invalid=config(2);
  invalid.resolvers.image='a';
  assert.throws(()=>registry.prepare(invalid));
  registry.prepare(config(3)).discard();
  const stale=registry.prepare(config(5));
  registry.prepare(config(4))();
  assert.throws(stale);
  const pending=registry.prepare(config(6));
  await Promise.all([registry.close(),registry.close()]);
  assert.throws(pending);
  assert.deepEqual(closed,[2,3,5,1,6,4]);
});

test('shared content candidates survive either discard order and close once after the last owner',async()=>{
  for (const first of [0,1]) {
    const gate=Promise.withResolvers();
    let calls=0,completed=0;
    const shared={
      async card(){assert.equal(calls,0);},
      async close(){calls++;await gate.promise;completed++;},
    };
    const plugin={id:'fixture',create:({value})=>value ? shared : {card:async()=>undefined}};
    const config=value=>({providers:{a:{plugin:'fixture',options:{value}}},
      resolvers:{image:null,detail:null,document:null,card:'a'}});
    const registry=new ContentRegistry(vision,config(0),[plugin]);
    const candidates=[registry.prepare(config(1)),registry.prepare(config(2))];
    candidates[first].discard();
    await tick();
    candidates[1-first]();
    await registry.get('card')('https://example.invalid/',()=>assert.fail(),signal());
    const done=[];
    const closing=[registry.close(),registry.close()].map(work=>work.then(()=>done.push(completed)));
    await tick();
    assert.equal(calls,1);
    assert.deepEqual(done,[]);
    gate.resolve();
    await Promise.all(closing);
    assert.deepEqual(done,[1,1]);
  }
});

test('invalid providers cannot silently switch tasks or endpoints, and recovery publishes one validated config',t=>{
  const path=join(temp(t),'content.local.json');
  writeFileSync(path,'{}');
  const settings=new ContentSettings(path,vision);
  assert.equal(settings.registry.get('image'),undefined);
  assert.ok(settings.snapshot().warning);
  const valid=serviceConfig('https://private.example.org/analyze?key=private-key');
  writeFileSync(path,JSON.stringify(valid));
  settings.reload();
  const before=settings.snapshot();
  assert.ok(!before.warning);
  assert.doesNotMatch(JSON.stringify(before),/example|private-key/);
  const {version,resolvers,cacheHours}=before;
  for (const id of ['local','missing','../a']) assert.throws(()=>settings.save({version,cacheHours,resolvers:{...resolvers,image:id}}));
  for (const url of ['file:///x','http://example.org','https://admin:pass@private.example.org']) {
    writeFileSync(path,JSON.stringify(serviceConfig(url)));
    assert.throws(()=>settings.reload());
    assert.deepEqual(settings.snapshot(),before);
  }
  writeFileSync(path,JSON.stringify(valid));
  settings.save({version,cacheHours,resolvers:{...resolvers,image:null}});
  assert.throws(()=>settings.save({version,cacheHours,resolvers}));
  assert.equal(JSON.parse(readFileSync(path)).providers.http.options.endpoint,valid.providers.http.options.endpoint);
});

test('document and share operations use the selected plugin and disabling them prevents I/O',async t=>{
  const resolver={id:'fixture',create:()=>({
    document:async(bytes,format)=>({text:format+':'+bytes.toString(),truncated:false}),
    card:async(url)=>({site:'X',title:'自定义',url}),
  })};
  const config={providers:{custom:{plugin:'fixture'}},resolvers:{image:null,detail:null,card:'custom',document:'custom'}};
  const registry=new ContentRegistry(vision,config,[resolver]);
  let downloads=0;
  const docs=new SessionDocuments(async()=>{downloads++;return Buffer.from('ok');},Date.now,registry);
  t.after(()=>docs.clear(()=>true));
  const m={...message(),attachments:[{id:'file',kind:'file'}]};
  docs.observe(m,[{id:'file',format:'txt',url:'private-link'}]);
  const [{id}]=docs.options(m,[m]);
  assert.equal((await docs.read(m,id,undefined,signal())).excerpt,'txt:ok');
  const web=new WebAgent(()=>({}),undefined,undefined,registry);
  assert.equal((await web.readCard('group','https://x.com/a/status/123',signal())).title,'自定义');
  registry.prepare({...config,resolvers:{...config.resolvers,document:null,card:null}})();
  assert.deepEqual(docs.options(m,[m]),[]);
  await assert.rejects(docs.read(m,id,undefined,signal()),{code:'DISABLED'});
  assert.equal(downloads,1);
  assert.equal(web.cardAvailable,false);
  assert.equal(await web.readCard('group','https://x.com/a/status/123',signal()),undefined);
});

test('HTTP errors and redirects cannot leak originals or silently fall back to Pi, and switching clears only a failed attempt',async t=>{
  let forwarded=0,calls=0;
  const server=createServer((req,res)=>{
    if (req.url==='/other') forwarded++;
    res.writeHead(307,{Location:'/other'});res.end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const cfg=serviceConfig('http://127.0.0.1:'+server.address().port+'/bad');
  const registry=new ContentRegistry({ready:true,async describeImage(){calls++;return {summary:'已恢复'};}},cfg);
  const dir=temp(t),cache=new ImageCache(dir,limits,registry,async()=>bytes);
  t.after(()=>cache.close());
  assert.equal((await enrich(cache)).attachments[0].description,undefined);
  assert.equal(calls,0);
  assert.equal(forwarded,0);
  assert.deepEqual(readdirSync(dir),[digest+'.bin']);
  registry.prepare(defaults)();
  assert.equal((await enrich(cache)).attachments[0].description,'已恢复');
  assert.equal(calls,1);
});

test('turning off both image operations avoids fetching the original until a separate authorized consumer requests it',async t=>{
  const registry=new ContentRegistry(vision,{...defaults,resolvers:{...defaults.resolvers,image:null,detail:null}});
  let downloads=0;
  const cache=new ImageCache(temp(t),limits,registry,async()=>{downloads++;return bytes;});
  t.after(()=>cache.close());
  const m=await enrich(cache);
  assert.match(m.attachments[0].description,/不支持/);
  assert.equal(downloads,0);
  assert.deepEqual(await cache.original(m,'img',[{id:'img',url:'fake'}],signal()),bytes);
  assert.equal(downloads,1);
});

test('a two-way plugin has independent input and output references, including revocation during encoding',async()=>{
  const {prepareDelivery}=await import('../../bin/harness/content/outgoing.js');
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const dual={id:'dual',create:({name})=>({
    image:{ready:()=>true,describe:async()=>({summary:name})},
    send:{image:async data=>{
      if (name==='delayed') {started.resolve();await release.promise;}
      return Buffer.concat([data,Buffer.from(name)]);
    }},
  })};
  const config={providers:{a:{plugin:'dual',options:{name:'receiver'}},b:{plugin:'dual',options:{name:'sender'}},
    late:{plugin:'dual',options:{name:'delayed'}}},
    resolvers:{image:'a',detail:null,card:null,document:null},senders:{image:'b',document:null,audio:null}};
  const registry=new ContentRegistry(vision,config,[dual]);
  const reply={groupId:'qq:123:group:G',replyToId:'anchor',sourceIds:['anchor'],
    segments:[{type:'text',text:'text'},{type:'image',data:Buffer.from('by ')}]};
  const encode=()=>prepareDelivery(registry,reply,signal(),()=>{});
  const first=await encode();
  assert.equal(first.reply.segments[1].data.toString(),'by sender');
  assert.equal(reply.segments[1].data.toString(),'by ');
  assert.equal(first.reply.replyToId,reply.replyToId);
  const select=(incoming,outgoing)=>registry.prepare({...config,resolvers:{...config.resolvers,image:incoming},
    senders:{...config.senders,image:outgoing}})();
  select(null,'b');
  first.guard();
  assert.equal(registry.get('image'),undefined);
  assert.equal((await encode()).reply.segments[1].data.toString(),'by sender');
  select('a',null);
  assert.throws(first.guard,{code:'QQ_DENIED'});
  assert.equal((await registry.get('image').describe()).summary,'receiver');
  await assert.rejects(encode(),{code:'QQ_DENIED'});
  select('a','late');
  const waiting=encode();
  await started.promise;
  select('a','a');
  release.resolve();
  await assert.rejects(waiting,{code:'QQ_DENIED'});
  assert.equal((await encode()).reply.segments[1].data.toString(),'by receiver');
});

test('a sender-only save never changes a resolver and rejects assigning an input-only provider',t=>{
  const path=join(temp(t),'content.local.json');
  writeFileSync(path,JSON.stringify(defaults));
  const s=new ContentSettings(path,vision);
  const {version,resolvers,senders,cacheHours}=s.snapshot();
  assert.equal(senders.document,resolvers.document);
  assert.throws(()=>s.senders({version,senders:{...senders,image:'pi'}}));
  s.senders({version,senders:{...senders,document:null,image:'compatible'}});
  const after=s.snapshot();
  assert.deepEqual(after.resolvers,resolvers);
  assert.equal(s.registry.sender('document'),undefined);
  assert.equal(typeof s.registry.get('document'),'function');
  s.save({version:after.version,resolvers:{...resolvers,audio:'speech',image:null},cacheHours});
  assert.deepEqual(s.snapshot().senders,after.senders);
  assert.equal(new ContentSettings(path,vision).snapshot().senders.audio,'standard');
});

test('Pi preview limits persist through the content editor without changing the detail resolver',t=>{
  const path=join(temp(t),'content.local.json');
  writeFileSync(path,JSON.stringify(defaults));
  const settings=new ContentSettings(path,vision);
  const {version,services,resolvers}=settings.snapshot();
  const service=services.find(s=>s.plugin==='pi-vision');
  assert.equal(service.controls.find(c=>c.key==='previewEdge').value,1024);
  assert.throws(()=>settings.options({version,id:service.id,values:{previewEdge:7}}));
  settings.options({version,id:service.id,values:{previewEdge:0}});
  const next=new ContentSettings(path,vision).snapshot();
  assert.equal(next.services.find(s=>s.id===service.id).controls.find(c=>c.key==='previewEdge').value,0);
  assert.deepEqual(next.resolvers,resolvers);
});

test('HTTP detail crops only the approved asset and separates crop coordinates in the cache',async t=>{
  const {createRequire}=await import('node:module');
  const sharp=createRequire(new URL('../../bin/package.json',import.meta.url))('sharp');
  const photo=await sharp({create:{width:100,height:50,channels:3,background:'green'}}).png().toBuffer();
  const images=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const data=JSON.parse(Buffer.concat(chunks));
    if(data.task==='image')return res.end(JSON.stringify({summary:'green'}));
    images.push(Buffer.from(data.images[0].base64,'base64'));
    res.end(JSON.stringify({items:[{status:'observed',basis:'crop '+images.length}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const cfg=serviceConfig('http://127.0.0.1:'+server.address().port+'/recognize');
  const cache=new ImageCache(temp(t),limits,new ContentRegistry(vision,cfg),async()=>photo);
  t.after(()=>cache.close());
  const m=await enrich(cache);
  const crop=x=>cache.detail(m,{action:'inspect',message:m,from:'current',
    selected:[{asset:m.attachments[0],index:1}],query:{question:'细节',intent:'text',position:'all',
      region:{x,y:0,width:0.5,height:1}}},signal(),()=>{});
  assert.equal((await crop(0)).basis,'crop 1');
  assert.equal((await crop(0)).basis,'crop 1');
  assert.equal((await crop(0.5)).basis,'crop 2');
  assert.equal((await inspect(cache,m,'细节')).basis,'crop 3');
  assert.equal((await sharp(images[0]).metadata()).width,50);
  assert.deepEqual(images[2],photo);
});

test('HTTP sticker review receives only the original, rejects ordinary results and caches rejection within a group',async t=>{
  const observed=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const data=JSON.parse(Buffer.concat(chunks));
    observed.push(data);
    if (data.task==='image')
      return res.end(JSON.stringify({summary:'preview',sticker:{reusable:true,mood:'开心',scene:'同伴通过考试'}}));
    if (observed.length===2) return res.end(JSON.stringify({items:[{status:'observed',basis:'好笑'}]}));
    res.end(JSON.stringify({review:{suitable:false}}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const config=serviceConfig('http://127.0.0.1:'+server.address().port+'/recognize');
  const registry=new ContentRegistry(vision,config);
  const cache=new ImageCache(temp(t),limits,registry,async()=>bytes);
  t.after(()=>cache.close());
  const m=await enrich(cache);
  await assert.rejects(cache.reviewSticker(m,digest,signal()));
  const [a,b]=await Promise.all([cache.reviewSticker(m,digest,signal()),cache.reviewSticker(m,digest,signal())]);
  assert.deepEqual(a,{suitable:false});
  assert.deepEqual(a,b);
  assert.deepEqual(await cache.reviewSticker(m,digest,signal()),a);
  assert.equal(observed.length,3);
  assert.deepEqual(observed[2],{task:'detail',images:[{mediaType:'image/png',base64:bytes.toString('base64')}],
    query:{intent:'sticker_review'}});
  const other=await enrich(cache,'qq:a:group:two');
  await cache.reviewSticker(other,digest,signal());
  assert.equal(observed.length,4);
  registry.prepare({...config,resolvers:{...config.resolvers,detail:null}})();
  assert.equal(await cache.reviewSticker(m,digest,signal()),undefined);
});

for (const inFlight of [false,true]) test('switching detail services isolates '+(inFlight?'in-flight':'cached')+
  ' sticker verdicts for the same room and original',{timeout:8000},async t=>{
  const {verdict}=await import('./sticker-fixtures.mjs');
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const counts=[0,0],endpoints=[];
  for (const index of [0,1]) {
    const server=createServer(async(req,res)=>{
      for await (const _ of req) {}
      counts[index]++;
      if (index===0 && counts[0]===1 && inFlight) {
        started.resolve();
        await release.promise;
      }
      const review=index===0?{suitable:false}:verdict({reusable:true,mood:'无奈',scene:'朋友再次忘记带伞'});
      res.end(JSON.stringify({review}));
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    endpoints.push('http://127.0.0.1:'+server.address().port+'/review');
    t.after(()=>{release.resolve();server.close();});
  }
  const config=serviceConfig(endpoints[0]);
  config.providers.second={plugin:'http-vision',options:{endpoint:endpoints[1],tasks:['detail']}};
  const registry=new ContentRegistry(vision,config);
  const cache=new ImageCache(temp(t),limits,registry,async()=>bytes);
  t.after(()=>cache.close());
  async function source(id) {
    const m={...message(),id};
    await cache.original(m,'img',[{id:'img'}],signal());
    return m;
  }
  const first=await source('first'),second=await source('next');
  const check=m=>cache.reviewSticker(m,digest,AbortSignal.timeout(5000));
  const initial=cache.reviewGuard();
  const pending=check(first);
  if (inFlight) await started.promise;
  else assert.equal((await pending).suitable,false);
  const swap={...config,resolvers:{...config.resolvers,detail:'second'}};
  registry.prepare(swap)();
  assert.equal(initial(),false);
  const fresh=check(second);
  release.resolve();
  if (inFlight) assert.equal(await pending,undefined);
  assert.equal((await fresh).suitable,true);
  const guard=cache.reviewGuard();
  registry.prepare({...swap,cacheHours:{...swap.cacheHours,detail:1}})();
  assert.equal(guard(),true);
  assert.equal((await check(first)).suitable,true);
  assert.deepEqual(counts,[1,1]);
  registry.prepare(config)();
  assert.equal(guard(),false);
  assert.equal(initial(),false,'returning to A cannot revive an old permission to publish');
  assert.equal((await check(first)).suitable,false);
  assert.deepEqual(counts,[2,1]);
});

for (const inFlight of [false,true]) test('Pi detail rebinding retires '+(inFlight?'pending':'cached')+' sticker approvals',async t=>{
  const {ModelRouter}=await import('../../bin/harness/models.js');
  const {loadConfig}=await import('../../bin/harness/config.js');
  const {verdict}=await import('./sticker-fixtures.mjs');
  const started=Promise.withResolvers(),release=Promise.withResolvers(),calls=[];
  const target=model=>({provider:'openai-codex',model,ready:true,reasoning:'none',images:true,search:false});
  const selection=model=>({...target('main'),agents:{detail:target(model)}});
  const providers={'openai-codex':{async complete(req,route){
    assert.equal(req.role,'detail');
    calls.push(route.model);
    if (inFlight && calls.length===1) {started.resolve();await release.promise;}
    return {text:JSON.stringify(route.model==='A'?verdict({reusable:true,mood:'无奈',scene:'朋友再次忘记带伞'}):{suitable:false})};
  }}};
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  const router=new ModelRouter(config,'deepseek',providers,undefined,selection('A'));
  const registry=new ContentRegistry(router);
  const resolver=registry.get('detail');
  const cache=new ImageCache(temp(t),limits,registry,async()=>bytes);
  t.after(()=>{release.resolve();cache.close();});
  const m=message();
  await cache.original(m,'img',[{id:'img'}],signal());
  const review=()=>cache.reviewSticker(m,digest,signal());
  const valid=cache.reviewGuard();
  const prior=review();
  if (inFlight) await started.promise;
  else assert.equal((await prior).suitable,true);
  router.refreshPi(selection('B'),providers);
  assert.equal(registry.get('detail'),resolver);
  assert.equal(valid(),false);
  const next=review();
  release.resolve();
  if (inFlight) await assert.rejects(prior,{code:'TOOL_POLICY_CHANGED'});
  assert.equal((await next).suitable,false);
  assert.equal((await review()).suitable,false);
  router.refreshPi(selection('A'),providers);
  assert.equal(valid(),false);
  assert.equal((await review()).suitable,true);
  assert.deepEqual(calls,['A','B','A']);
});
