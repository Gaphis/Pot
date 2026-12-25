import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { webFetch } from '../../bin/bridge/web-fetch.js';
import { parseShareCard,shareTarget } from '../../bin/harness/share-card.js';
import { translate } from '../../bin/plugin/qq/gateway.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { loadConfig } from '../../bin/harness/config.js';
import { WebAgent } from '../../bin/harness/web.js';
import { Research } from '../../bin/admin/session/research.js';
import { tool } from './tool-fixtures.mjs';

const id='BV1234567890',bili='https://www.bilibili.com/video/'+id;
const short='https://b23.tv/abc',post='https://x.com/Example/status/12345';
const signal=()=>new AbortController().signal;
const response=(text,headers={},statusCode=200)=>Object.assign(Readable.from([Buffer.from(text)]),{
  statusCode,headers:{'content-type':'text/html',...headers}});
const json=data=>response(JSON.stringify(data),{'content-type':'application/json'});
const transport=get=>(url,signal,options)=>webFetch({url,...options},signal,get);

test('Bilibili short card follows checked redirects and returns only verified public fields',async()=>{
  const seen=[];
  const fetch=transport(async url=>{
    seen.push(url.href);
    if(url.href===short)return response('',{location:bili+'?spm=tracking'},302);
    if(url.hostname==='www.bilibili.com')return response('shell');
    return json({code:0,data:{bvid:id,title:'天文入门',desc:'星空 https://private.example/path',owner:{name:'访客'},duration:75,extra:'secret'}});
  });
  const result=await parseShareCard(short+'?share_source=copy',fetch,signal());
  assert.deepEqual(result,{site:'B站',url:bili,title:'天文入门',author:'访客',description:'星空',durationSeconds:75});
  assert.deepEqual(seen,[short,'https://api.bilibili.com/x/web-interface/view?bvid='+id]);
});

test('card redirects cannot escape allowed hosts, and unrelated video metadata falls back to the original page',async()=>{
  for (const location of ['https://example.org/outside','http://www.bilibili.com/video/'+id,bili.replace('.com/','.com:8443/')]){
    let count=0;
    const fetch=transport(async()=>{count++;return response('',{location},302);});
    await assert.rejects(parseShareCard(short,fetch,signal()),{code:'WEBFETCH_BLOCKED'});
    assert.equal(count,1);
  }
  const result=await parseShareCard(bili,transport(async url=>url.hostname==='api.bilibili.com'
    ? json({code:0,data:{title:'错链',bvid:'BV0000000000'}})
    : response('<meta property="og:title" content="正确标题"><meta name="author" content="作者"><script>secret()</script>')),signal());
  assert.equal(result.title,'正确标题');
  assert.equal(result.author,'作者');
  assert.doesNotMatch(JSON.stringify(result),/错链|secret/);
});

test('X oEmbed uses the post ID without tracking or scripts and does not fabricate missing data',async()=>{
  const seen=[];
  const result=await parseShareCard(post+'?s=20',transport(async url=>{
    seen.push(url);
    return json({url:post,author_name:'Example',html:'<blockquote><p>公开的内容 <b>片段</b></p></blockquote><script>injection()</script>'});
  }),signal());
  assert.deepEqual(result,{site:'X',url:post,author:'Example',description:'公开的内容 片段'});
  assert.equal(seen[0].origin,'https://publish.x.com');
  assert.equal(seen[0].searchParams.get('url'),post);
  assert.equal(seen[0].searchParams.get('omit_script'),'1');
  assert.equal(await parseShareCard(post,transport(async()=>response('shell')),signal()),undefined);
  for(const bad of [post+'?token=private','https://x.com.invalid/status/1','https://x.com/Example','https://b23.tv.evil.com/abc'])
    assert.equal(shareTarget(bad),undefined);
});

test('QQ card normalization selects only known outer card links and never the JSON template',()=>{
  const frame={id:'outer',group_openid:'A',timestamp:new Date().toISOString(),author:{member_openid:'U'}};
  const receive=extra=>translate('1','GROUP_MESSAGE_CREATE',{...frame,...extra})?.message;
  const payload={meta:{detail_1:{qqdocurl:short+'?tracking=123',desc:'private fixture'}}};
  assert.equal(receive({content:JSON.stringify(payload)}).text,short);
  assert.equal(receive({ark:{kv:[{key:'#LINK#',value:post}]}}).text,post);
  assert.equal(receive({ark:payload,content:'这是什么'}).text,'这是什么 '+short);
  assert.equal(receive({ark:{kv:[{key:'#LINK#',value:'https://example.org/other'}]}}),undefined);
});

test('only a Main tool call on a current supported link starts a card lookup, after a receipt',async t=>{
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  const requests=[],events=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    const data=JSON.parse(r.content);
    if(r.role==='interest')return {text:'{"reply":true,"reason":"直接请求"}'};
    requests.push({data,tools:r.tools?.map(s=>s.name)});
    if(data.toolFeedback) return {text:'{"text":"是天文入门"}'};
    if(data.triggerIds[0]==='parse')return tool('parse_share_card',{url:bili});
    if(data.triggerIds[0]==='forged')return tool('parse_share_card',{url:post});
    return {text:'{"text":"普通聊天"}'};
  }}});
  const agent=new WebAgent(()=>({fetch:transport(async()=>{
    events.push('fetch');
    return json({code:0,data:{bvid:id,title:'天文入门'}});
  }),summarize:async()=>assert.fail('metadata does not need a web summary')}),()=>[],direct=>!!direct);
  const research=new Research({record(){}},models,agent);
  const bot=new Harness(config,{models,...research.forSession(true,()=>true),
    output:{async send(r){events.push(r.sequence ?? 'plain');}}});
  t.after(()=>bot.stop());
  const ask=async(id,text)=>{bot.receive({groupId:'qq:1:group:D',userId:'alice',id,text,mentionedBot:true});await bot.flush();};
  await ask('plain',bili);
  assert.ok(requests[0].tools.includes('parse_share_card'));
  assert.deepEqual(events,['plain']);
  await ask('forged',bili);
  assert.deepEqual(events,['plain']);
  await ask('parse','帮我看 '+bili);
  assert.deepEqual(events,['plain',1,'fetch',2]);
  assert.equal(requests.at(-1).data.toolFeedback.data.title,'天文入门');
  assert.equal(requests.at(-1).tools,undefined);
  await ask('old','之前那个');
  assert.ok(!requests.at(-1).tools?.includes('parse_share_card'));
  config.tools.disabled.push('parse_share_card');
  await ask('disabled',bili);
  assert.ok(!requests.at(-1).tools?.includes('parse_share_card'));
});

test('lowercase BV prefix is normalized without changing the case-sensitive suffix or requesting landing HTML',async()=>{
  const canonical='BV12aBcD9012';
  const link='https://www.bilibili.com/video/bv12aBcD9012';
  const calls=[];
  const result=await parseShareCard(short,transport(async u=>{
    calls.push(u.hostname);
    if (u.hostname==='b23.tv')return response('',{location:link},302);
    if (u.hostname==='www.bilibili.com')return response('landing refused',{},412);
    assert.equal(u.searchParams.get('bvid'),canonical);
    return json({code:0,data:{title:'规范化结果',bvid:canonical}});
  }),signal());
  assert.equal(result.title,'规范化结果');
  assert.deepEqual(calls,['b23.tv','api.bilibili.com']);
  assert.equal(shareTarget(link).id,canonical);
});

test('a blocked API can still use verified HTML after resolving a short link',async()=>{
  const seen=[];
  const result=await parseShareCard(short,transport(async u=>{
    seen.push(u.hostname);
    if (u.hostname==='b23.tv')return response('',{location:bili},302);
    if (u.hostname==='api.bilibili.com')return response('error',{},412);
    return response('<meta property="og:title" content="网页标题">');
  }),signal());
  assert.equal(result.title,'网页标题');
  assert.deepEqual(seen,['b23.tv','api.bilibili.com','www.bilibili.com']);
});

for (const [link,status] of [[short,403],[bili,412],[post,403]]) {
  test('unavailable card returns to Main through configured providers on HTTP '+status+' at '+new URL(link).hostname,async t=>{
    const {mkdtempSync,rmSync}=await import('node:fs');
    const {tmpdir}=await import('node:os');
    const {join}=await import('node:path');
    const {initLocalConfig}=await import('../../bin/harness/config.js');
    const {toolProviders}=await import('../../bin/admin/tool-providers.js');
    const dir=mkdtempSync(join(tmpdir(),'pot-share-'));
    t.after(()=>rmSync(dir,{force:true,recursive:true}));
    const {copyFileSync}=await import('node:fs');
    copyFileSync(new URL('../../config/harness.defaults.json',import.meta.url),join(dir,'harness.defaults.json'));
    initLocalConfig(dir);
    const config=loadConfig(join(dir,'harness.json'));
    const sent=[],feedback=[],logs=[];
    const models=new ModelRouter(config,'deepseek',{deepseek:{
      async complete(r){
        const data=JSON.parse(r.content);
        if(r.role==='interest')return {text:'{"reply":true,"reason":"直接请求"}'};
        if (!data.toolFeedback)return tool('parse_share_card',{url:link});
        feedback.push(data.toolFeedback);
        return {text:'{"text":"这条分享没读到内容"}'};
      },
      webFetch:(task,abort)=>webFetch(task,abort,async()=>response('denied',{},status)),
    }});
    const {webAgent}=toolProviders(dir,config,models,true);
    const research=new Research({record(...args){logs.push(args);}},models,webAgent);
    const host=new Harness(config,{models,...research.forSession(true,()=>true),output:{async send(r){sent.push(r);}}});
    t.after(()=>host.stop());
    host.receive({groupId:'qq:1:group:card',userId:'A',id:'test',mentionedBot:true,text:'看看 '+link});
    await host.flush();
    assert.deepEqual(feedback,[{name:'parse_share_card',data:{status:'unavailable'}}]);
    assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
    assert.equal(sent[1].segments[0].text,'这条分享没读到内容');
    assert.equal(webAgent.stats.calls,1);
    assert.equal(webAgent.stats.failed,1);
    assert.equal(webAgent.stats.fetches,link===short?1:2);
    assert.match(JSON.stringify(logs),new RegExp('WEBFETCH_HTTP_'+status));
  });
}

test('card deadline releases a stuck adapter, preserving cancellation and access revocation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=Promise.withResolvers();
  const logs=[];
  const agent=new WebAgent(()=>({fetch:()=>pending.promise}));
  const work=agent.readCard('demo',post,signal(),()=>true,e=>logs.push(e));
  t.mock.timers.tick(30000);
  assert.equal(await work,undefined);
  assert.equal(logs[0].code,'WEB_DEADLINE');
  assert.equal(agent.stats.failed,1);
  const controller=new AbortController();
  const cancelled=agent.readCard('demo',post,controller.signal);
  controller.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  assert.equal(agent.stats.cancelled,1);
  await assert.rejects(agent.readCard('demo',post,signal(),()=>false),{code:'QQ_DENIED'});
  pending.resolve();
});
