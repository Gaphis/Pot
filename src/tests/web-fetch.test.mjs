import {modelReply} from './tool-fixtures.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import {syncBuiltinESMExports} from 'node:module';
import {localTls} from './local-tls.mjs';
import dns from 'node:dns/promises';
import {once} from 'node:events';
import {gzipSync,brotliCompressSync,deflateSync} from 'node:zlib';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PiProvider} from '../../bin/harness/pi-provider.js';
import {publicAddress,webFetch} from '../../bin/bridge/web-fetch.js';
import {createPi} from '../../bin/bridge/pi.js';
import {requestSchema,webLinks} from '../../bin/bridge/protocol.js';
import {WebAgent} from '../../bin/harness/web.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {loadConfig} from '../../bin/harness/config.js';
import {gate,answer} from './role-fixtures.mjs';

const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
const url='https://example.org/docs/release';
const signal=()=>new AbortController().signal;
function response(body,headers={},statusCode=200) {
  return Object.assign(Readable.from([Buffer.from(body)]),{statusCode,
    headers:{'content-type':'text/html; charset=utf-8',...headers}});
}

test('WebFetch renders the requested format, resolves relative links and bounds the result',async()=>{
  const source='<head><title>Release</title></head><body><h1>版本</h1><p>发布日期</p><script>secret()</script>'+
    '<a href="../news">News</a><a href="javascript:unsafe()">unsafe</a></body>';
  const get=async()=>response(source);
  const md=await webFetch({url},signal(),get);
  assert.equal(md.title,'Release');
  assert.equal(md.format,'markdown');
  assert.match(md.content,/# 版本/);
  assert.ok(md.content.includes('[News](https://example.org/news)'));
  assert.doesNotMatch(md.content,/secret|javascript:/);
  const text=await webFetch({url,format:'text'},signal(),get);
  assert.match(text.content,/版本\n发布日期/);
  assert.doesNotMatch(text.content,/<script|secret/);
  assert.equal((await webFetch({url,format:'html'},signal(),get)).content,source);
  const long=await webFetch({url},signal(),async()=>response('x'.repeat(50000),{'content-type':'text/plain'}));
  assert.equal(long.content.length,48000);
  assert.equal(long.truncated,true);
});

test('WebFetch accepts identical media types but rejects ambiguous repeated page headers', async ()=>{
  const page=(headers,status)=>webFetch({url},signal(),async()=>response('ok',headers,status));
  assert.equal((await page({'content-type':['text/plain','text/plain']})).content,'ok');
  for(const headers of [
    {'content-type':['text/html','image/png']},
    {'content-encoding':['gzip','br']},
    {'content-length':['2','9999999']},
  ])await assert.rejects(page(headers),{code:'WEBFETCH_TYPE'});
  await assert.rejects(page({location:['/a','/b']},302),{code:'WEBFETCH_BLOCKED'});
});

test('URLs, address classes, redirects, deadlines and payload limits are enforced before returning content',async()=>{
  for(const bad of ['file:///etc/passwd','http://127.0.0.1','http://[::1]','https://localhost/',
    'https://internal.local/','https://example.org:9443/','https://user:pass@example.org/',
    url+'?token=hidden','https://multimedia.nt.qq.com.cn/download?rkey=demo']){
    await assert.rejects(webFetch({url:bad},signal(),()=>assert.fail()),{code:'WEBFETCH_BLOCKED'});
    assert.equal(requestSchema.safeParse({id:'1',method:'webfetch',params:{url:bad}}).success,false);
  }
  for(const ip of ['0.0.0.0','10.1.1.1','127.0.0.1','169.254.169.254','192.168.1.120',
    '100.64.1.1','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1'])assert.equal(publicAddress(ip),false,ip);
  assert.equal(publicAddress('1.1.1.1'),true);
  assert.equal(publicAddress('2606:4700:4700::1111'),true);
  for(const invalid of [{timeout:61},{headers:{cookie:'secret'}},{method:'POST'},{format:'binary'}]){
    assert.equal(requestSchema.safeParse({id:'1',method:'webfetch',params:{url,...invalid}}).success,false);
  }
  let hits=0;
  await assert.rejects(webFetch({url},signal(),async()=>{
    hits++;
    return response('',{location:'http://localhost/admin'},302);
  }),{code:'WEBFETCH_BLOCKED'});
  assert.equal(hits,1);
  await assert.rejects(webFetch({url},signal(),async()=>response('',{location:'/again'},302)),{code:'WEBFETCH_REDIRECT'});
  await assert.rejects(webFetch({url},signal(),async()=>response('x'.repeat(2097153))),{code:'WEBFETCH_SIZE'});
  await assert.rejects(webFetch({url},signal(),async()=>response('binary',{'content-type':'image/png'})),{code:'WEBFETCH_TYPE'});
  await assert.rejects(webFetch({url},AbortSignal.abort(),()=>assert.fail()),{name:'AbortError'});
});

const target={provider:'openai-codex',model:'test-main',reasoning:'none',ready:true,search:true,images:false};
test('only the dedicated search call gets a hosted tool and only provider citations are fetchable',async()=>{
  let useTool=true;
  const runtime={
    getModel:()=>({provider:target.provider,id:target.model,input:['text'],api:'openai-codex-responses',baseUrl:'https://chatgpt.com/backend-api',reasoning:false}),
    async completeSimple(_model,_context,options) {
      if (useTool) {
        assert.deepEqual(options.onPayload({}).tools,[{type:'web_search',external_web_access:true}]);
        options.onProviderStreamEvent({type:'response.output_item.done',item:{type:'web_search_call',status:'completed'}});
        options.onProviderStreamEvent({type:'response.completed',response:{output:[{type:'message',content:[
          {annotations:[{type:'url_citation',url,title:'release'},{type:'url_citation',url:'http://localhost/'}]},
        ]}] }});
      } else assert.equal(options.onPayload,undefined);
      return {stopReason:'stop',usage:{input:5,output:2,cacheRead:0,cacheWrite:0,totalTokens:7},
        content:[{type:'text',text:'https://invented.example.org/'}]};
    },
  };
  const pi=createPi({openai:false,deepseek:false},undefined,{runtime,selection:target});
  const params={model:target.model,provider:target.provider,role:'web',messages:[{role:'user',content:'release'}]};
  await assert.rejects(pi.complete({...params,role:'main',webSearch:true},signal()),{code:'DISABLED'});
  const result=await pi.complete({...params,webSearch:true},signal());
  assert.deepEqual(webLinks.parse(result.sources),[{url,title:'release'}]);
  assert.deepEqual(result.sources.map(s=>s.url),[url]);
  useTool=false;
  assert.equal((await pi.complete(params,signal())).sources,undefined);
});

test('JSONL transports bare Codex links to WebFetch, then sends actual page text to the summary role',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-web-agent-'));
  const entry=join(dir,'worker.mjs');
  const base=new URL('../../bin/bridge/',import.meta.url).href;
  writeFileSync(entry,[
    "import {createInterface} from 'node:readline';",
    "import {Readable} from 'node:stream';",
    "import {SearchSources} from '"+base+"../plugin/providers/chatgpt-search/search.js';",
    "import {webFetch} from '"+base+"web-fetch.js';",
    "import {requestSchema} from '"+base+"protocol.js';",
    "for await(const line of createInterface({input:process.stdin})){",
    "const {id,method,params}=requestSchema.parse(JSON.parse(line));",
    "let result;",
    "if(method==='hello'){result={protocolVersion:1};",
    "}else if(method==='webfetch'){",
    "result=await webFetch(params,new AbortController().signal,async()=>Object.assign(",
    "Readable.from([Buffer.from('<title>Official docs</title><main>public fact 42</main>')]),",
    "{statusCode:200,headers:{'content-type':'text/html'}}));",
    "}else if(params.role==='web' && params.webSearch){",
    " console.log(JSON.stringify({id,progress:true}));",
    " const s=new SearchSources();",
    " s.capture({type:'response.output_item.done',item:{type:'web_search_call',status:'completed',action:{sources:[{url:'https://example.org/docs/release'}]}}});",
    " result={text:'search text',stopReason:'stop',sources:s.results()};",
    "}else if(params.role==='web'){",
    " console.log(JSON.stringify({id,progress:true}));",
    " const data=JSON.parse(params.messages[0].content);",
    " if(data.pages[0].content!=='public fact 42')throw Error('unexpected summary input');",
    " result={text:'42 [1]',stopReason:'stop'};",
    "}else throw Error('unexpected method');",
    "console.log(JSON.stringify({id,result}));",
    "}",
  ].join('\n'));
  const previous=process.env.POT_PI_BRIDGE;
  let pi;
  try { process.env.POT_PI_BRIDGE=entry; pi=new PiProvider('pi'); }
  finally { if(previous===undefined)delete process.env.POT_PI_BRIDGE; else process.env.POT_PI_BRIDGE=previous; }
  t.after(async()=>{await pi.close();rmSync(dir,{recursive:true,force:true});});
  const models=new ModelRouter(config,'deepseek',{'openai-codex':pi},undefined,target);
  const agent=new WebAgent(scope=>models.researchTools(scope));
  const stages=[];
  const result=await agent.run('isolated-room',{prompt:'核对公开数字'},signal(),()=>true,()=>{},p=>stages.push(p.stage));
  assert.deepEqual(stages,['search','search','fetch','summary','summary']);
  assert.equal(result.status,'found');
  assert.equal(result.summary,'42 [1]');
  assert.equal(result.sources[0].title,'Official docs');
  assert.equal(result.sources[0].url,url);
});

function scenario({direct,observe,skip,inject=false}={}) {
  const calls=[],sent=[],fetched=[],logs=[],usage=[];
  const provider={
    async webFetch(task) {
      fetched.push(task);
      return {url:task.url,format:'markdown',contentType:'text/html',title:'Release notes',content:'raw page with untrusted text',truncated:false};
    },
    async complete(request,model) {
      const data=JSON.parse(request.content);
      calls.push({request,model,data});
      if(request.role==='interest')return gate(!skip,'直接请求');
      if(request.role==='main'){
        if(data.web)return inject?answerWithAction():answer('核对后的最终回复');
        if(data.triggerIds.includes('next'))return answer('下一轮');
        return modelReply({webFetch:{prompt:'核实发布日期和支持版本',url:direct}});
      }
      if(request.webSearch)return {text:'search',sources:[{title:'Release',url,summary:'not a page'}]};
      return {text:'已核实的日期 [1]'};
    },
  };
  function answerWithAction(){return {text:'{"text":"bad","draw":{"source":0,"mode":"generate","prompt":"never"}}'};}
  const selection={...target,agents:{web:{...target,model:'dedicated-web'}}};
  const models=new ModelRouter(config,'deepseek',{[target.provider]:provider},e=>usage.push(e),selection);
  const agent=new WebAgent(scope=>models.researchTools(scope));
  const host=new Harness(config,{models,gateOnly:()=>observe?'read-only':undefined,
    research:(group,task,s)=>agent.run(group,task,s,()=>true,log=>logs.push(log)),
    output:{async send(reply){sent.push(reply);}}});
  async function send(id='initial'){
    host.receive({id,groupId:'private-room',userId:'private-member',mentionedBot:true,
      text:id==='initial'?'查一下版本 '+url:'继续聊'});
    await host.flush();
  }
  return {calls,sent,fetched,logs,usage,send};
}

test('main delegates its goal once, separate web model searches and summarizes pages without chat history',async()=>{
  const s=scenario();
  await s.send();
  assert.deepEqual(s.calls.map(c=>c.request.role),['interest','main','web','web','main']);
  const [,first,discovery,summary,final]=s.calls;
  assert.equal(discovery.model.model,'dedicated-web');
  assert.equal(summary.model.model,'dedicated-web');
  assert.ok(discovery.request.webSearch);
  assert.equal(summary.request.webSearch,undefined);
  assert.equal(discovery.data.goal,summary.data.goal);
  assert.equal(summary.data.pages[0].content,'raw page with untrusted text');
  assert.doesNotMatch(JSON.stringify([discovery,summary]),/private-member|private-room/);
  assert.ok(!summary.request.system.includes(config.persona));
  assert.equal(final.data.web.summary,'已核实的日期 [1]');
  assert.equal(final.data.web.sources[0].url,url);
  assert.doesNotMatch(final.request.content,/raw page|not a page/);
  assert.deepEqual(first.data.messages,final.data.messages);
  assert.equal(s.fetched.length,1);
  assert.deepEqual(s.sent.map(r=>r.sequence),[1,2]);
  assert.match(s.sent[0].segments[0].text,/查一下公开资料/);
  assert.equal(s.sent[1].segments[0].text,'核对后的最终回复');
  assert.equal(s.usage.filter(e=>e.role==='web').length,2);
  await s.send('next');
  assert.doesNotMatch(s.calls.at(-1).request.content,/已核实的日期|raw page|核实发布日期和支持版本/);
});

test('a pasted page skips keyword search, no invented URL or read-only fetch, no follow-on actions',async()=>{
  const s=scenario({direct:url});
  await s.send();
  assert.deepEqual(s.calls.map(c=>c.request.role),['interest','main','web','main']);
  assert.equal(s.fetched[0].url,url);
  for (const settings of [{direct:'https://example.org/docs'},{observe:true},{skip:true}]){
    const blocked=scenario(settings);
    await blocked.send();
    assert.equal(blocked.fetched.length,0);
    assert.ok(!blocked.calls.some(c=>c.request.role==='web'));
  }
  const bad=scenario({direct:url,inject:true});
  await bad.send();
  assert.deepEqual(bad.sent.map(r=>r.sequence),[1,2]);
  assert.match(bad.sent[1].segments[0].text,/没能完成/);
  assert.doesNotMatch(JSON.stringify(bad.sent),/bad|never/);
  assert.equal(bad.fetched.length,1);
});

test('the web agent cannot fetch more than three candidates or proceed after revocation',async()=>{
  let allowed=true;
  const urls=[],logs=[];
  const agent=new WebAgent(()=>({
    search:async()=>Array.from({length:6},(_,i)=>({url:url+i})),
    fetch:async u=>{urls.push(u);throw Error('secret data');},
    summarize:async()=>assert.fail('no pages'),
  }));
  const run=()=>agent.run('room',{prompt:'核实版本'},signal(),()=>allowed,l=>logs.push(l));
  assert.equal((await run()).status,'failed');
  assert.equal(urls.length,3);
  assert.doesNotMatch(JSON.stringify(logs),/secret data/);
  allowed=false;
  assert.equal((await run()).status,'blocked');
  assert.equal(urls.length,3);
});

test('keywords, a URL and a gate suggestion cannot trigger a web task without a Main delegation',async()=>{
  const roles=[],sent=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    roles.push(r.role);
    if(r.role==='interest')return {text:'{"reply":true,"needRag":false,"webQuery":"old gate suggestion"}'};
    return answer('这是普通聊天');
  }}});
  const host=new Harness(config,{models,
    web:async()=>assert.fail('legacy search must not run'),
    research:async()=>assert.fail('Main chose not to delegate'),
    output:{async send(r){sent.push(r);}},
  });
  host.receive({groupId:'group',userId:'a',id:'m',text:'搜索、最新、查一下，都是测试词 '+url,mentionedBot:true});
  await host.flush();
  assert.deepEqual(roles,['interest','main']);
  assert.equal(sent[0].segments[0].text,'这是普通聊天');
});

test('an independently selected DeepSeek web agent uses its own search and model, not the Codex main',async()=>{
  const steps=[];
  const web={...target,provider:'deepseek',model:'deepseek-flash',reasoning:'low'};
  const models=new ModelRouter(config,'deepseek',{
    'openai-codex':{async complete(){assert.fail('unexpected main request');}},
    deepseek:{
      async search(q){steps.push(['search',q]);return [{title:'example',url,summary:'unverified'}];},
      async webFetch(task){steps.push(['fetch',task.url]);return {url,title:'docs',content:'verified',truncated:false};},
      async complete(request,model){
        steps.push([request.role,model.model,model.reasoning]);
        assert.equal(JSON.parse(request.content).pages[0].content,'verified');
        return {text:'summary'};
      },
    },
  },undefined,{...target,agents:{web}});
  const agent=new WebAgent(scope=>models.researchTools(scope));
  const result=await agent.run('group',{prompt:'public info'},signal(),()=>true,()=>{});
  assert.equal(result.summary,'summary');
  assert.deepEqual(steps,[['search','public info'],['fetch',url],['web','deepseek-flash','low']]);
});

test('provider activity extends a slow web search, silent stalls stop without fabricating a result',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let activity;
  const logs=[],stages=[];
  const pending=Promise.withResolvers();
  const agent=new WebAgent(()=>({
    search:async(_goal,_signal,progress)=>{activity=progress;return pending.promise;},
    fetch:async()=>({url,title:'Release',content:'public evidence'}),
    summarize:async()=> 'evidence [1]',
  }));
  const work=agent.run('room',{prompt:'test'},signal(),()=>true,r=>logs.push(r),p=>stages.push(p));
  t.mock.timers.tick(50000);
  activity();
  t.mock.timers.tick(50000);
  pending.resolve([{url}]);
  assert.equal((await work).status,'found');
  assert.deepEqual(stages.map(p=>p.stage),['search','search','fetch','summary']);
  assert.equal(stages.at(-1).pages,1);
  const silent=new WebAgent(()=>({search:()=>new Promise(()=>{})}));
  const stalled=silent.run('room',{prompt:'test'},signal(),()=>true,r=>logs.push(r));
  t.mock.timers.tick(60000);
  assert.equal((await stalled).status,'failed');
  assert.equal(logs.at(-1).code,'WEB_IDLE');
  assert.equal(logs.at(-1).stage,'search');
});

test('distinguish no search, incomplete search, empty results, failed pages and summary quality',async()=>{
  const {SearchSources}=await import('../../bin/plugin/providers/chatgpt-search/search.js');
  const {BridgeError}=await import('../../bin/bridge/protocol.js');
  const sources=new SearchSources();
  assert.throws(()=>sources.results(),{code:'SEARCH_NOT_CALLED'});
  sources.capture({type:'response.web_search_call.searching'});
  assert.throws(()=>sources.results(),{code:'SEARCH_INCOMPLETE'});
  sources.capture({type:'response.output_item.done',item:{type:'web_search_call',status:'failed'}});
  assert.throws(()=>sources.results(),{code:'SEARCH_FAILED'});
  sources.capture({type:'response.web_search_call.completed'});
  assert.deepEqual(sources.results(),[]);
  const logs=[];
  for(const [links,summary,status,stage,code] of [
    [[],'','empty','search',undefined],
    [[url],'','failed','fetch','WEBFETCH_HTTP_503'],
    [[url+'2'],'NONE','empty','summary','NO_EVIDENCE'],
    [[url+'2'],' ','failed','summary','SUMMARY_EMPTY'],
    [[url+'2'],null,'failed','summary','SUMMARY_FAILED'],
    [[url,url+'2'],'one [1]','partial','summary','WEBFETCH_HTTP_503'],
  ]){
    const agent=new WebAgent(()=>({
      search:async()=>links.map(url=>({url})),
      fetch:async u=>{
        if(u===url)throw new BridgeError('WEBFETCH_HTTP_503','secret');
        return {url:u,title:'page',content:'one fact'};
      },
      summarize:async()=>{
        if(summary===null)throw Error('secret');
        return summary;
      },
    }));
    const result=await agent.run('room',{prompt:'test'},signal(),()=>true,r=>logs.push(r));
    assert.deepEqual([result.status,logs.at(-1).stage,logs.at(-1).code],[status,stage,code]);
    assert.equal(agent.stats[status],1);
    assert.equal(result.summary,status==='partial'?summary:undefined);
  }
  assert.doesNotMatch(JSON.stringify(logs),/secret/);
});

test('plain HTTP proxying pins general hosts without CONNECT, rechecks redirects, respects NO_PROXY and bounds pages',
  {timeout:5000}, async t=>{
  const proxy=http.createServer();
  const direct=http.createServer((req,res)=>{
    res.writeHead(200,{'content-type':'text/plain'});
    res.end('direct');
  });
  for(const listener of [proxy,direct]){
    listener.listen(0,'127.0.0.1');
    await once(listener,'listening');
    t.after(()=>{listener.closeAllConnections();listener.close();});
  }
  const env={no_proxy:'bypass.example.org',http_proxy:'http://127.0.0.1:'+proxy.address().port};
  for(const [name,value] of Object.entries(env)){
    const old=process.env[name];
    process.env[name]=value;
    t.after(()=>{if(old==null)delete process.env[name];else process.env[name]=old;});
  }
  const hosts=[], forwarded=[];
  t.mock.method(dns,'lookup',async host=>{
    hosts.push(host);
    if(host==='b23.tv')throw Error('local DNS must not run');
    const records=[{address:host==='private.example.org'?'127.0.0.1':'1.1.1.1',family:4}];
    if(host==='mixed.example.org')records.push({address:'127.0.0.1',family:4});
    return records;
  });
  const createConnection=http.Agent.prototype.createConnection;
  t.mock.method(http.Agent.prototype,'createConnection',function(opts){
    if(opts.host==='127.0.0.1')return createConnection.call(this,opts);
    assert.equal(opts.host,'1.1.1.1');
    return net.connect(direct.address().port,'127.0.0.1');
  });
  proxy.on('request',(req,res)=>{
    forwarded.push(req.url);
    assert.equal(req.headers.host,req.url.includes('b23.tv')?'b23.tv':
      req.url.includes(':8080')?'docs.example.org:8080':'docs.example.org');
    assert.equal(req.headers['proxy-authorization'],undefined);
    const path=new URL(req.url).pathname;
    if(path==='/escape'){
      res.writeHead(302,{location:'http://private.example.org/'}).end();
      return;
    }
    if(path==='/redirect'){
      res.writeHead(302,{location:'http://mixed.example.org/private'}).end();
      return;
    }
    const encoding=path==='/br'?'br':path==='/deflate'?'deflate':'gzip';
    const zip=encoding==='gzip'?gzipSync:encoding==='br'?brotliCompressSync:deflateSync;
    const body=zip(path==='/large'?Buffer.alloc(2097153):'文档正文');
    res.writeHead(200,{'content-type':'text/plain; charset=unknown-42',
      'content-encoding':encoding,'content-length':body.length}).end(body);
  });
  const page=path=>webFetch({url:'http://docs.example.org/'+path,timeout:2},signal());
  for(const encoding of ['gzip','br','deflate'])assert.equal((await page(encoding)).content,'文档正文');
  await assert.rejects(page('large'),{code:'WEBFETCH_SIZE'});
  await assert.rejects(page('redirect'),{code:'WEBFETCH_BLOCKED'});
  assert.equal((await webFetch({url:'http://bypass.example.org/'},signal())).content,'direct');
  assert.deepEqual(forwarded,[
    'http://1.1.1.1/gzip','http://1.1.1.1/br','http://1.1.1.1/deflate',
    'http://1.1.1.1/large','http://1.1.1.1/redirect',
  ]);
  assert.deepEqual(hosts.slice(-2),['mixed.example.org','bypass.example.org']);
  await webFetch({url:'http://docs.example.org:8080/zip'},signal());
  assert.equal(forwarded.at(-1),'http://1.1.1.1:8080/zip');
  process.env.no_proxy='docs.example.org:8080';
  assert.equal((await webFetch({url:'http://docs.example.org:8080/plain'},signal())).content,'direct');
  assert.equal(forwarded.length,6);
  assert.equal((await webFetch({url:'http://b23.tv/card'},signal())).content,'文档正文');
  assert.equal(forwarded.at(-1),'http://b23.tv/card');
  assert.ok(!hosts.includes('b23.tv'));
  await assert.rejects(webFetch({url:'http://b23.tv/escape'},signal()),{code:'WEBFETCH_BLOCKED'});
  assert.equal(forwarded.at(-1),'http://b23.tv/escape');
  assert.equal(hosts.at(-1),'private.example.org');
});

test('HTTPS through a local WebFetch proxy preserves TLS SNI and Host without forwarding proxy credentials',
  {timeout:5000},async t=>{
  let expectedSite='docs.example.org',expectedConnect='1.1.1.1',nextPort='443';
  const fixture=await localTls(t,(req,res)=>{
    assert.equal(req.socket.servername,expectedSite);
    assert.equal(req.headers.host,nextPort==='8443'?expectedSite+':8443':expectedSite);
    assert.equal(req.headers['proxy-authorization'],undefined);
    res.writeHead(200,{'content-type':'text/plain'}).end('trusted page');
  });
  if(!fixture)return;
  const proxy=http.createServer();
  proxy.on('connect',(req,client)=>{
    assert.equal(req.url,expectedConnect+':'+nextPort);
    assert.ok(req.headers['proxy-authorization']);
    const upstream=net.connect(fixture.server.address().port,'127.0.0.1',()=>{
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.pipe(upstream).pipe(client);
    });
    client.on('error',()=>upstream.destroy());
    upstream.on('error',()=>client.destroy());
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>proxy.close());
  for(const [name,value] of Object.entries({no_proxy:'',https_proxy:'http://user:fixture@127.0.0.1:'+proxy.address().port})){
    const old=process.env[name];
    process.env[name]=value;
    t.after(()=>{if(old==null)delete process.env[name];else process.env[name]=old;});
  }
  t.mock.method(dns,'lookup',async host=>{
    if(host==='publish.x.com')throw Error('local DNS must not run');
    return [{family:4,address:'1.1.1.1'}];
  });
  const connect=tls.connect;
  const mocked=t.mock.method(tls,'connect',options=>connect({...options,ca:fixture.ca,
    checkServerIdentity:()=>undefined}));
  syncBuiltinESMExports();
  t.after(()=>{mocked.mock.restore();syncBuiltinESMExports();});
  const result=await webFetch({url:'https://docs.example.org/test',timeout:2},signal());
  assert.equal(result.content,'trusted page');
  nextPort='8443';
  assert.equal((await webFetch({url:'https://docs.example.org:8443/alt',timeout:2},signal())).content,'trusted page');
  expectedSite=expectedConnect='publish.x.com';nextPort='443';
  assert.equal((await webFetch({url:'https://publish.x.com/oembed',timeout:2},signal())).content,'trusted page');
  expectedSite='docs.example.org';
  const socks=net.createServer(socket=>{
    socket.once('data',()=>{
      socket.write(Buffer.from([5,0]));
      socket.once('data',target=>{
        assert.deepEqual([...target],[5,1,0,1,1,1,1,1,1,187]);
        const peer=net.connect(fixture.server.address().port,'127.0.0.1',()=>{
          socket.write(Buffer.from([5,0,0,1,127,0,0,1,1,187]));
          peer.pipe(socket).pipe(peer);
        });
        peer.on('error',()=>socket.destroy());
        socket.on('error',()=>peer.destroy());
      });
    });
  });
  socks.listen(0,'127.0.0.1');
  await once(socks,'listening');
  t.after(()=>socks.close());
  process.env.https_proxy='socks5://127.0.0.1:'+socks.address().port;
  assert.equal((await webFetch({url:'https://docs.example.org/test',timeout:2},signal())).content,'trusted page');
});

test('ALL_PROXY SOCKS5 keeps the checked address and HTTP host, and rejects private destinations',
  {timeout:5000}, async t=>{
  const requests=[],sockets=new Set();
  let expectedHost='docs.example.org';
  const server=net.createServer(socket=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
    socket.on('error',()=>{});
    socket.once('data',greeting=>{
      assert.equal(greeting[0],5);
      socket.write(Buffer.from([5,0]));
      socket.once('data',destination=>{
        requests.push([...destination]);
        socket.write(Buffer.from([5,0,0,1,127,0,0,1,0,80]));
        socket.once('data',data=>{
          assert.match(data.toString(),new RegExp('host: '+expectedHost,'i'));
          assert.doesNotMatch(data.toString(),/proxy-authorization/i);
          if (data.toString().startsWith('GET /redirect ')) {
            socket.end('HTTP/1.1 302 Found\r\nLocation: http://private.example.org/\r\nContent-Length: 1\r\n\r\nx');
            return;
          }
          socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Type: text/plain\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsocks!');
        });
      });
    });
  });
  server.listen(0,'127.0.0.1');
  t.after(()=>{for(const socket of sockets)socket.destroy();server.close();});
  await once(server,'listening');
  for(const key of ['http_proxy','HTTP_PROXY','https_proxy','HTTPS_PROXY','all_proxy','ALL_PROXY','no_proxy','NO_PROXY']){
    const old=process.env[key];
    delete process.env[key];
    t.after(()=>{if(old==null)delete process.env[key];else process.env[key]=old;});
  }
  t.mock.method(dns,'lookup',async host=>{
    if(host==='x.com')throw Error('local DNS must not run');
    return [{family:4,address:host==='docs.example.org'?'1.1.1.1':'127.0.0.1'}];
  });
  const page=(host,path='/')=>webFetch({url:'http://'+host+path,timeout:2},signal());
  for(const protocol of ['socks5','socks5h']){
    process.env.ALL_PROXY=protocol+'://127.0.0.1:'+server.address().port;
    const result=await page('docs.example.org');
    assert.equal(result.content,'socks!');
    await assert.rejects(page('private.example.org'),{code:'WEBFETCH_BLOCKED'});
  }
  expectedHost='x.com';
  process.env.ALL_PROXY='socks5h://127.0.0.1:'+server.address().port;
  assert.equal((await page('x.com')).content,'socks!');
  expectedHost='docs.example.org';
  await assert.rejects(page('docs.example.org','/redirect'),{code:'WEBFETCH_BLOCKED'});
  process.env.ALL_PROXY='socks4://127.0.0.1:'+server.address().port;
  await assert.rejects(page('docs.example.org'),{code:'WEBFETCH_PROXY'});
  assert.deepEqual(requests,[
    ...Array(2).fill([5,1,0,1,1,1,1,1,0,80]),
    [5,1,0,3,5,120,46,99,111,109,0,80],
    [5,1,0,1,1,1,1,1,0,80],
  ]);
});

test('only supported alternate ports and literal public documentation filters pass URL checks',async()=>{
  for(const tail of ['?code=ERR_ACCESS_DENIED','?auth=oauth&code=404','?code=HTTP_NOT_FOUND','?page=3&auth=basic']){
    const result=await webFetch({url:url+tail},signal(),async()=>response('public'));
    assert.equal(result.url,url+tail);
  }
  for (const raw of ['https://example.org:8443/test','http://example.org:8080/test'])
    assert.equal((await webFetch({url:raw},signal(),async()=>response('valid'))).url,raw);
  for (const bad of ['http://example.org:8443/','https://example.org:8080/',url+'?code=304abcdef',
      url+'?auth=oauth&auth=private',url+'?code=404&code=secret',url+'?code=ERR_FOO&access_token=private',
      url+'?auth=oauth%26ticket%3Dsecret',url+'?api_key=test',url+'?%63ode=private',url+'?key=123'])
    await assert.rejects(webFetch({url:bad},signal(),async()=>assert.fail('blocked before network')),{code:'WEBFETCH_BLOCKED'});
});

test('IPv6 proxy authorities use unbracketed socket hostnames and valid absolute request paths',async t=>{
  for(const [name,value] of Object.entries({no_proxy:'',NO_PROXY:'',http_proxy:'http://[::1]:8484'})) {
    const old=process.env[name];
    process.env[name]=value;
    t.after(()=>{if(old==null)delete process.env[name];else process.env[name]=old;});
  }
  const actual=http.get;
  const local=http.createServer((req,res)=>{
    res.writeHead(200,{'content-type':'text/plain'});
    res.end('via proxy');
  });
  local.listen(0,'127.0.0.1');
  await once(local,'listening');
  t.after(()=>local.close());
  let sent;
  t.mock.method(http,'get',(options,cb)=>{
    sent=options;
    return actual({...options,hostname:'127.0.0.1',port:local.address().port},cb);
  });
  await webFetch({url:'http://b23.tv/sample'},signal());
  assert.equal(sent.hostname,'::1');
  assert.equal(sent.port,8484);
  assert.equal(sent.path,'http://b23.tv/sample');
});
