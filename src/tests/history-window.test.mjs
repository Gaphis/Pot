import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../bin/harness/config.js';
import { configSchema, messageSchema } from '../../bin/harness/contracts.js';
import { buildContext } from '../../bin/harness/agents.js';
import { GateHistory, shortId } from '../../bin/harness/gate-history.js';
import { parseAnalysis } from '../../bin/harness/mention.js';
import { mediaMaxAge } from '../../bin/bridge/protocol.js';

const groupId = 'qq:123:group:test';
const config = loadConfig(new URL('../../config/harness.json', import.meta.url));
const make = (id,text,extra={}) => messageSchema.parse({
  groupId, id:String(id), userId:'speaker', text, timestamp:1730000000000, ...extra,
});
const window = {kib:8,keep:10};
const prepare = (h,m,view=window) => h.prepare('stable','direct',[m],256000,512,{},view);
function populate(h,n=220) {
  for (let i=0;i<n;i++) h.append(make(i, 'discussion ' + i + ' about a trip to the observatory'));
}

test('bounded requests keep an exact prefix between rotations without changing the stored conversation',()=>{
  const h=new GateHistory('main');
  populate(h);
  const a=make('a','first');
  h.append(a);
  const saved=h.snapshot();
  const full=prepare(h,a,{...window,kib:0});
  const first=prepare(h,a);
  const data=JSON.parse(first.content);
  const size=Buffer.byteLength(first.content);
  assert.ok(size < Buffer.byteLength(full.content)/2);
  assert.equal(data.historySummary.covered+data.messages.length,221);
  assert.ok(data.messages.length>=11);
  assert.equal(data.messages.at(-1).text,'first');
  assert.equal(first.compaction,undefined);
  first.record({input:1234,cacheRead:4096,output:4});
  assert.equal(h.stats().inputTokens,5330);
  assert.equal(h.stats().omitted,data.historySummary.covered);
  assert.equal(h.stats().summarized,0);
  assert.deepEqual(h.snapshot(),saved);
  const b=make('b','second');
  h.append(b);
  const next=prepare(h,b);
  assert.ok(next.content.startsWith(first.content.split('],"kind":')[0]));
  const reopened=new GateHistory('main',saved);
  reopened.append(b);
  assert.equal(prepare(reopened,b).content,next.content);
  assert.equal(reopened.cacheSessionId,h.cacheSessionId);
});

test('a short view preserves explicit quotes, current image sources and complete triggers without crossing arrival cutoffs',()=>{
  const h=new GateHistory();
  const quote=make('long-explicit-quote-id','same room quoted');
  const picture=make('picture','photo',{attachments:[{kind:'image/png',id:'pic',description:'red train'}]});
  h.append(quote);h.append(picture);
  populate(h);
  const question=make('q','问题'.repeat(1000),{replyToId:quote.id});
  h.append(question);
  const another=make('next','second trigger');
  h.append(another);
  h.append(make('later','must never be visible'));
  const ctx=buildContext({...config,historyWindowKiB:{...config.historyWindowKiB,interest:8}},'interest',{
    kind:'batch',gateHistory:h,triggers:[question,another],imageOptions:[{messageId:'picture',source:1,count:1,from:'recent'}],
  },512);
  const data=JSON.parse(ctx.content);
  assert.equal(data.messages[0].id,shortId(quote.id,groupId));
  assert.equal(data.messages[1].attachments[0].description,'red train');
  assert.equal(data.messages.at(-2).text,question.text);
  assert.deepEqual(data.triggerIds,['q','next']);
  assert.doesNotMatch(ctx.content,/must never be visible/);
  assert.doesNotMatch(ctx.content,/long-explicit-quote-id/);
  h.expireMedia(Date.now()+mediaMaxAge+100);
  assert.doesNotMatch(prepare(h,question,{...window,pins:['picture']}).content,/red train/);
});

test('large old forwards are bounded only in the request, not in the current trigger or saved rows',()=>{
  const h=new GateHistory();
  const m=make('photo','看这里',{
    embedded:[{kind:'forward',text:'大段转发'.repeat(1200),path:'1'}],
    attachments:[{kind:'image',id:'p',description:'a flower'}],
  });
  h.append(m);
  assert.equal(JSON.parse(prepare(h,m).content).messages[0].embedded[0].text,m.embedded[0].text);
  const next=make('q','这是什么？');
  h.append(next);
  const data=JSON.parse(prepare(h,next).content);
  assert.equal(data.messages[0].clipped,true);
  assert.equal(data.messages[0].embedded,undefined);
  assert.equal(data.messages[0].attachments[0].description,'a flower');
  assert.equal(JSON.parse(h.snapshot().rows[0]).embedded[0].text,m.embedded[0].text);
});

test('mention references use validated recent indexes including a directly quoted older message',()=>{
  const h=new GateHistory('mention');
  const target=make('long-quoted-message-id','old but explicit');
  h.append(target);
  populate(h);
  const q=make('q','which?',{replyToId:target.id});
  h.append(q);
  const ids=h.preceding(q,10).map(m=>m.id);
  assert.equal(ids.length,10);
  assert.equal(ids[0],shortId(target.id, groupId));
  assert.equal(ids.at(-1),'219');
  const json=JSON.parse(prepare(h,q,{...window,pins:ids}).content);
  assert.ok(ids.every(id=>json.messages.some(m=>m.id===id)));
  assert.deepEqual(parseAnalysis('{"sourceIndexes":[0,9,0],"summary":"quoted"}',ids).sourceIds,[ids[0],ids[9]]);
  assert.throws(()=>parseAnalysis('{"sourceIndexes":[10],"summary":"bad"}',ids),{code:'MENTION_SOURCE'});
  assert.throws(()=>parseAnalysis('{"sourceIds":["elsewhere"],"summary":"bad"}',ids),{code:'MENTION_SOURCE'});
  assert.throws(()=>parseAnalysis('not json',ids),{code:'MENTION_JSON'});
});

test('optional Main context stays at the request tail and history windows can be disabled per role',()=>{
  const h=new GateHistory('main');
  populate(h);
  const last=make('q','now?');
  h.append(last);
  const normal={kind:'direct',triggers:[last],mainHistory:h};
  const cfg=configSchema.parse({...config,historyWindowKiB:{main:8}});
  const plain=buildContext(cfg,'main',normal);
  const enriched=buildContext(cfg,'main',{...normal,lookupOffer:'聊天记录',pendingTasks:['task'],mention:{
    mode:'analyzed',summary:'temporary analysis',sourceIds:['218'],
  }});
  assert.equal(plain.system,enriched.system);
  assert.ok(enriched.content.startsWith(plain.content.split('],"kind":')[0]));
  assert.doesNotMatch(plain.content,/temporary analysis/);
  const full=buildContext({...cfg,historyWindowKiB:{...cfg.historyWindowKiB,main:0}},'main',normal);
  assert.equal(JSON.parse(full.content).messages.length,221);
  assert.ok(JSON.parse(plain.content).messages.length<100);
});

test('quoted albums and pinned forwards keep speakers, every image and bounded forwarded evidence',()=>{
  const h=new GateHistory('mention');
  const album=make('album','原图',{senderName:'小白',attachments:Array.from({length:4},(_,i)=>({
    kind:'image',id:'a'+i,path:String(i),quoted:true,description:'图'+i+' 的描述'.repeat(32),
  })),embedded:[{path:'1',kind:'forward',sender:'甲',text:'转发证据'.repeat(100)}]});
  h.append(album);
  populate(h);
  h.append(make('big','转发',{embedded:[{kind:'forward',path:'1',sender:'乙',text:'超长正文'.repeat(4000)}]}));
  const q=make('question','第2张是谁',{replyToId:'album'});
  h.append(q);
  const saved=h.snapshot();
  const {messages}=JSON.parse(prepare(h,q,{kib:12,keep:10,pins:['big']}).content);
  assert.equal(messages[0].senderName,'小白');
  assert.deepEqual(messages[0].attachments,album.attachments);
  assert.deepEqual(messages[0].embedded,album.embedded);
  assert.equal(messages.at(-2).embedded[0].sender,'乙');
  assert.match(messages.at(-2).embedded[0].text,/超长正文/);
  assert.ok(Buffer.byteLength(JSON.stringify(messages.at(-2)))<=12288);
  assert.equal(messages.at(-2).clipped,true);
  assert.deepEqual(h.snapshot(),saved);
});

test('Main preserves an older album selected by the mention agent even without a direct quote',()=>{
  const h=new GateHistory('main');
  const album=make('old','图集',{attachments:Array.from({length:4},(_,i)=>({
    kind:'image',id:'image'+i,description:'第'+i+'张'+'海边'.repeat(60),
  }))});
  h.append(album);
  populate(h);
  const last=make('ask','第二张呢');
  h.append(last);
  const ctx=buildContext({...config,historyWindowKiB:{...config.historyWindowKiB,main:8}},'main',{
    kind:'direct',mainHistory:h,triggers:[last],
    mention:{mode:'analyzed',sourceIds:['old'],summary:'追问图集'},
  });
  assert.deepEqual(JSON.parse(ctx.content).messages[0].attachments,album.attachments);
});
