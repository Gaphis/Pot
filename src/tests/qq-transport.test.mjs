import {modelReply} from './tool-fixtures.mjs';
import { connect as tcpConnect } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import https from 'node:https';
import tls from 'node:tls';
import { test } from 'node:test';
import { QQGateway } from '../../bin/plugin/qq/gateway.js';
import { localVoice } from '../../bin/admin/local-voice.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { Controller } from '../../bin/admin/controller.js';
import { loadConfig } from '../../bin/harness/config.js';
import { imageLimit } from '../../bin/bridge/image-file.js';
import { qqAgent, probeQQ, protocolEnv } from '../../bin/network/qq.js';
import { downloadImage } from '../../bin/plugin/qq/images.js';
import { fixture } from './voice-fixture.mjs';
import { directRouter } from './role-fixtures.mjs';
import { localTls } from './local-tls.mjs';

const { WebSocketServer } = createRequire(new URL('../../bin/package.json',import.meta.url))('ws');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');

// Replace only the network destination. Keep the HTTPS client, certificate
// validation, HTTP parser, URL checks and WebSocket handshake in production code.
async function localQQ(t,handle) {
  const fixture=await localTls(t,handle);
  if(!fixture)return;
  const {server,ca}=fixture;
  const local=new https.Agent({keepAlive:false});
  local.createConnection=options=>tls.connect({
    host:'127.0.0.1',port:server.address().port,servername:options.servername||options.host,ca,
  });
  const agent=qqAgent('https://api.bot.qq.com');
  t.mock.method(agent,'addRequest',local.addRequest.bind(local));
  t.after(()=>local.destroy());
  return server;
}

test('QQ CDN checks every hop, HTTP errors, early and streamed byte limits and invalid originals',async t=>{
  const paths=[];
  if(!await localQQ(t,(req,res)=>{
    paths.push(req.url);
    const redirect=location=>res.writeHead(302,{location}).end();
    if(req.url==='/valid')return redirect('/ok');
    if(req.url==='/outside')return redirect('https://example.org/image');
    if(req.url==='/loop')return redirect('/loop');
    if(req.url==='/declared')return res.writeHead(200,{'content-length':imageLimit+1}).end();
    if(req.url==='/stream') {
      const block=Buffer.alloc(65536);
      let remaining=imageLimit+block.length;
      const write=()=>{
        while(remaining>0){
          remaining-=block.length;
          if(!res.write(block)){res.once('drain',write);return;}
        }
        res.end();
      };
      return write();
    }
    if(req.url==='/invalid')return res.end('not an image');
    if(req.url==='/ok')return res.end(png);
    res.writeHead(404).end();
  })) return;
  const get=(name,size)=>downloadImage({url:'https://cdn.qpic.cn/'+name,id:'img',size},AbortSignal.timeout(5000));
  await assert.rejects(get('local-limit',imageLimit+1),/IMAGE_SIZE/);
  assert.deepEqual(await get('valid'),png);
  await assert.rejects(get('outside'),/IMAGE_URL/);
  assert.deepEqual(paths,['/valid','/ok','/outside']);
  await assert.rejects(get('loop'),/IMAGE_REDIRECT/);
  await assert.rejects(get('invalid'),/IMAGE_FORMAT/);
  await assert.rejects(get('missing'),/IMAGE_HTTP/);
  await assert.rejects(get('declared'),/IMAGE_HTTP/);
  await assert.rejects(get('stream'),/IMAGE_SIZE/);
});

test('QQ uses real TLS and WebSocket I/O, validates gateway origins and redacts errors',async t=>{
  let mode='probe';
  const requests=[];
  const server=await localQQ(t,(req,res)=>{
    req.resume();
    requests.push([req.method,req.url,req.headers.authorization]);
    if(mode==='probe')return res.writeHead(401).end();
    if(req.url==='/app/getAppAccessToken')return res.end(JSON.stringify({access_token:'offline',expires_in:3600}));
    if(mode==='oversize')return res.end(JSON.stringify({url:'wss://api.bot.qq.com/',body:'字'.repeat(360000)}));
    if(mode==='denied')return res.writeHead(403).end('{"message":"fake-private-data"}');
    if(mode==='invalid')return res.writeHead(502).end('fake-private-data');
    res.end(JSON.stringify({url:mode}));
  });
  if(!server)return;
  const ws=new WebSocketServer({server});
  t.after(()=>{for(const peer of ws.clients)peer.terminate();ws.close();});
  let upgrades=0;
  ws.on('connection',socket=>{
    upgrades++;
    socket.send(JSON.stringify({op:10,d:{heartbeat_interval:15000}}));
    socket.once('message',frame=>{
      assert.equal(JSON.parse(frame).op,2);
      socket.send(JSON.stringify({op:0,t:'READY',s:1,d:{session_id:'session',user:{username:'fixture'}}}));
    });
  });
  assert.equal(await probeQQ(),401);
  assert.deepEqual(requests[0],['GET','/gateway',undefined]);
  for(mode of ['denied','invalid','oversize','ws://api.bot.qq.com','wss://example.org','wss://api.bot.qq.com:444','wss://api.bot.qq.com/']){
    const result=Promise.withResolvers();
    const gateway=new QQGateway({appId:'123',appSecret:'fake-local'},{
      online:name=>result.resolve({name}),failed:(message,retryable)=>result.resolve({message,retryable}),
    });
    try {
      await gateway.start();
      const event=await result.promise;
      if(mode==='wss://api.bot.qq.com/') assert.equal(event.name,'fixture');
      else{
        assert.ok(event.message,mode);
        assert.doesNotMatch(event.message,/fake-private-data|offline/);
        assert.equal(event.retryable,mode==='invalid'||mode==='oversize');
      }
    } finally { gateway.close(); }
    assert.deepEqual(requests.at(-2),['POST','/app/getAppAccessToken',undefined]);
    assert.deepEqual(requests.at(-1),['GET','/gateway','QQBot offline']);
  }
  assert.equal(upgrades,1);
});

test('QQ media requests omit the text field for an image-only repeat on the wire',async t=>{
  const sent=[];
  if(!await localQQ(t,async(req,res)=>{
    let data='';
    for await(const chunk of req)data+=chunk;
    if(req.url==='/app/getAppAccessToken')return res.end(JSON.stringify({access_token:'local',expires_in:7200}));
    if(req.url==='/v2/groups/G/files')return res.end(JSON.stringify({file_info:'fixture-image'}));
    if(req.url==='/v2/groups/G/messages')sent.push(JSON.parse(data));
    res.end(JSON.stringify({id:'sent-'+sent.length}));
  }))return;
  const gateway=new QQGateway({appId:'123',appSecret:'local'},{allowReply:()=>true});
  t.after(()=>gateway.close());
  const base={groupId:'qq:123:group:G',replyToId:'a',sourceIds:['a'],repeat:true};
  const image={type:'image',data:png};
  for(const segments of [[image],[{type:'text',text:'配文'},image],[{type:'text',text:'第一行\n第二行'}]])
    await gateway.send({...base,segments},AbortSignal.timeout(4000));
  assert.deepEqual(sent[0],{msg_id:'a',msg_seq:1,msg_type:7,media:{file_info:'fixture-image'}});
  assert.equal(sent[1].content,'配文');
  assert.equal(sent[2].content,'第一行\n第二行');
});

test('QQ retries only explicit image format rejections before delivery and preserves the original sticker',async t=>{
  const sharp=createRequire(new URL('../../bin/package.json',import.meta.url))('sharp');
  const still=await sharp({create:{width:32,height:28,channels:4,background:'#33aa22'}}).webp().toBuffer();
  const motion=await sharp(Buffer.concat([Buffer.alloc(96),Buffer.alloc(96,255)]),
    {raw:{width:8,height:8,channels:3,pageHeight:4}}).webp({delay:[100,200]}).toBuffer();
  const uploads=[],sent=[],issues=[];
  let mode,allowed=true;
  if(!await localQQ(t,async(req,res)=>{
    let data='';
    for await(const chunk of req)data+=chunk;
    if(req.url==='/app/getAppAccessToken')return res.end('{"access_token":"local","expires_in":7200}');
    const fail=()=>res.writeHead(400).end('{"code":850019,"message":"private details"}');
    if(req.url.endsWith('/files')){
      uploads.push(JSON.parse(data));
      if(mode==='other')return res.writeHead(400).end('{"code":850031}');
      if(mode==='denied')allowed=false;
      if(mode==='always'||(mode!=='message'&&uploads.length===1))return fail();
      return res.end('{"file_info":"uploaded"}');
    }
    sent.push(JSON.parse(data));
    if(mode==='message')return fail();
    res.end('{"id":"sent"}');
  }))return;
  const gateway=new QQGateway({appId:'123',appSecret:'local'},{
    allowReply:()=>allowed,imageRejected:(...args)=>issues.push(args),
  });
  t.after(()=>gateway.close());
  const send=(scenario,data)=>{
    mode=scenario; allowed=true; uploads.length=sent.length=0;
    return gateway.send({groupId:'qq:123:group:G',replyToId:'a',sourceIds:['a'],reference:'ref-A',
      segments:[{type:'text',text:'配文'},{type:'image',sticker:{digest:'0'.repeat(64)},data}]},AbortSignal.timeout(5000));
  };
  for (const [data,format,pages] of [[still,'png',1],[motion,'gif',2]]){
    const original=Buffer.from(data);
    await send('once',data);
    assert.deepEqual(uploads.map(u=>u.file_name),['sticker.webp','sticker.'+format]);
    assert.ok(uploads.every(u=>u.srv_send_msg===false && u.file_type===1));
    assert.deepEqual(Buffer.from(uploads[0].file_data,'base64'),original);
    assert.deepEqual(data,original);
    const meta=await sharp(Buffer.from(uploads[1].file_data,'base64')).metadata();
    assert.equal(meta.format,format);
    assert.equal(meta.pages??1,pages);
    assert.deepEqual(sent,[{msg_id:'a',msg_seq:1,msg_type:7,content:'配文',media:{file_info:'uploaded'},
      message_reference:{message_id:'ref-A'}}]);
    assert.deepEqual(issues.at(-1),['qq:123:group:G','image/webp','image/'+format]);
  }
  for(const [scenario,code,files,messages] of [['message','QQ_SEND_850019',1,1],['other','QQ_SEND_850031',1,0],
    ['denied','QQ_DENIED',1,0],['always','QQ_UPLOAD_850019',2,0]]){
    await assert.rejects(send(scenario,still),{code});
    assert.deepEqual([uploads.length,sent.length],[files,messages]);
  }
});

test('QQ child environment removes inherited provider keys and inherited proxy credentials',()=>{
  const parent={DEEPSEEK_API_KEY:'fake',OPENAI_API_KEY:'fake',ONEBOT_ACCESS_TOKEN:'fake',
    HTTPS_PROXY:'http://fake@127.0.0.1',npm_config_proxy:'fake',ALL_PROXY:'fake',LANG:'zh_CN'};
  const result=protocolEnv(parent);
  assert.equal(result.LANG,'zh_CN');
  assert.doesNotMatch(JSON.stringify(result),/fake/);
  assert.equal(parent.OPENAI_API_KEY,'fake');
});

test('Controller recovers a real QQ socket after missed heartbeat, resumes in order and stops on repeated 4004',
  {timeout:20000},async t=>{
  let tokens=0,heartbeats=0;
  const posts=[],handshakes=[],sockets=[];
  const server=await localQQ(t,async(req,res)=>{
    if(req.url==='/app/getAppAccessToken')
      return res.end(JSON.stringify({access_token:'fixture-'+(++tokens),expires_in:'bad'}));
    if(req.url==='/gateway')return res.end(JSON.stringify({url:'wss://api.bot.qq.com/'}));
    if(req.url==='/v2/groups/G/messages'){
      let body='';
      for await(const chunk of req)body+=chunk;
      posts.push([JSON.parse(body).msg_id,req.headers.authorization]);
      return res.end(JSON.stringify({id:'reply-'+posts.length}));
    }
    res.end('{}');
  });
  if(!server)return;
  const ws=new WebSocketServer({server});
  const push=(socket,d)=>socket.send(JSON.stringify(d));
  const message=(s,id)=>({op:0,t:'GROUP_AT_MESSAGE_CREATE',s,d:{
    id,timestamp:new Date().toISOString(),group_openid:'G',author:{member_openid:'U'},content:'/status',
  }});
  ws.on('connection',socket=>{
    const n=sockets.push(socket);
    push(socket,{op:10,d:{heartbeat_interval:1000}});
    socket.on('message',frame=>{
      const data=JSON.parse(frame);
      if(data.op===1){
        if(n!==1 || ++heartbeats===1)push(socket,{op:11});
        return;
      }
      handshakes.push(data);
      if(n===1)push(socket,{op:0,t:'READY',s:1,d:{session_id:'local-session',user:{username:'offline'}}});
      if(n===2){
        push(socket,message(2,'replayed'));
        push(socket,message(3,'second'));
        push(socket,{op:0,t:'RESUMED',s:4,d:{}});
      }
      if(n===3)socket.close(4004);
    });
  });
  const dir=mkdtempSync(join(tmpdir(),'pot-tls-resume-'));
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  const panel=new Controller({config,models:directRouter(config),allowSend:true,
    initialUrl:'ws://127.0.0.1:6700/',file:join(dir,'admin.local.json')});
  t.after(async()=>{
    await panel.shutdown();
    for(const peer of ws.clients)peer.terminate();
    ws.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const wait=async condition=>{
    for(let i=0;i<350;i++){
      if(condition())return;
      await delay(20);
    }
    assert.fail('Timed out in '+panel.snapshot().phase+' after '+handshakes.length+' handshakes');
  };
  await panel.action('qq-connect',{appId:'123',appSecret:'offline'});
  await wait(()=>panel.snapshot().phase==='online');
  await panel.action('qq-access',{groups:['G'],friends:[]});
  await panel.action('send-mode',{enabled:true});
  push(sockets[0],message(2,'first'));
  await wait(()=>posts.length===1);
  await wait(()=>panel.snapshot().phase==='retrying');
  assert.equal(heartbeats,2);
  await wait(()=>panel.snapshot().counts.sent===2);
  assert.equal(handshakes[0].op,2);
  assert.deepEqual(handshakes[1],{op:6,d:{token:'QQBot fixture-2',session_id:'local-session',seq:2}});
  assert.deepEqual(posts,[['first','QQBot fixture-1'],['second','QQBot fixture-2']]);
  sockets[1].close(4004);
  await wait(()=>panel.snapshot().phase==='error');
  assert.equal(tokens,3);
  assert.equal(handshakes[2].d.seq,4);
  assert.equal(panel.snapshot().sending,false);
});

test('QQ group and direct voices use the private media receipt and never send transcript text', async t=>{
  const calls=[];
  if(!await localQQ(t,async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    if(req.url==='/app/getAppAccessToken')return res.end('{"access_token":"fixture","expires_in":7200}');
    const body=JSON.parse(Buffer.concat(chunks));
    calls.push({path:req.url,body});
    if(req.url.endsWith('/files'))return res.end('{"file_info":"scoped-ticket"}');
    res.end('{"id":"voice-response"}');
  }))return;
  const gateway=new QQGateway({appId:'123',appSecret:'local'},{allowReply:()=>true});
  t.after(()=>gateway.close());
  const data=Buffer.from([2,...Buffer.from('#!SILK_V3'),3,0,1,2,3]);
  for(const [scope,route] of [['group:G','groups/G'],['friend:U','users/U']]){
    const result=await gateway.send({
      groupId:'qq:123:'+scope,sourceIds:['m'],replyToId:'m',
      segments:[{type:'voice',data,transcript:'never put this into QQ text'}],
    },AbortSignal.timeout(3000));
    assert.equal(result.id,'voice-response');
    assert.deepEqual(calls.at(-2),{path:'/v2/'+route+'/files',body:{
      file_name:'voice.silk',file_type:3,srv_send_msg:false,file_data:data.toString('base64'),
    }});
    assert.deepEqual(calls.at(-1),{path:'/v2/'+route+'/messages',body:{
      msg_type:7,msg_id:'m',msg_seq:1,media:{file_info:'scoped-ticket'},
    }});
  }
});

test('a real QQ websocket turn sends local WAV through the SILK worker and TLS file and message endpoints',
  {timeout:12000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-qq-speech-'));
  const calls=[],posts=[];
  const local=createServer(async(req,res)=>{
    if(req.url==='/v1/models')return res.end('{"data":[{"id":"qwen3-tts","root":"fixture-Base"}]}');
    if(req.url==='/v1/audio/voices')return res.end('{"voices":["demo"]}');
    let body='';
    for await(const data of req)body+=data;
    calls.push([req.url,JSON.parse(body).input]);
    res.end(fixture());
  });
  local.listen(0,'127.0.0.1');
  await once(local,'listening');
  t.after(()=>{local.closeAllConnections();local.close();rmSync(dir,{recursive:true,force:true});});
  const file=join(dir,'voice.json');
  writeFileSync(file,JSON.stringify({enabled:true,port:local.address().port,voice:'demo'}));
  const server=await localQQ(t,async(req,res)=>{
    if(req.url==='/app/getAppAccessToken')return res.end('{"access_token":"offline","expires_in":300}');
    if(req.url==='/gateway')return res.end('{"url":"wss://api.bot.qq.com/"}');
    if(req.method!=='POST')return res.end('{}');
    let body='';
    for await(const chunk of req)body+=chunk;
    posts.push([req.url,JSON.parse(body)]);
    res.end(req.url.endsWith('/files')?'{"file_info":"audio-token"}':'{"id":"delivered"}');
  });
  if(!server)return;
  const ws=new WebSocketServer({server});
  let peer;
  const push=event=>peer.send(JSON.stringify(event));
  ws.on('connection',socket=>{
    peer=socket;
    socket.on('message',frame=>{
      if(JSON.parse(frame).op===2)push({op:0,t:'READY',s:1,d:{session_id:'local',user:{username:'bot'}}});
      else push({op:11});
    });
    push({op:10,d:{heartbeat_interval:30000}});
  });
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete({role,tools}){
    if(role==='interest')return {text:'{"reply":true,"reason":"直接请求","needRag":false}'};
    if(role==='mention')return {text:'{"summary":"","sourceIndexes":[]}'};
    if(role==='main' && tools.some(t=>t.name==='reply_voice'))return modelReply({voice:true,text:'晚上好'});
    throw Error('Unexpected request');
  }}});
  const panel=new Controller({config,models,voice:localVoice(file),allowSend:true,
    initialUrl:'ws://127.0.0.1:6700/',file:join(dir,'admin.local.json')});
  t.after(async()=>{await panel.shutdown();for(const p of ws.clients)p.terminate();ws.close();});
  const wait=async predicate=>{
    for(let i=0;i<400 && !predicate();i++)await delay(15);
    assert.ok(predicate());
  };
  await panel.action('qq-connect',{appId:'123',appSecret:'offline'});
  await wait(()=>panel.snapshot().phase==='online');
  await panel.action('qq-access',{groups:['G'],friends:[]});
  await panel.action('send-mode',{enabled:true});
  push({op:0,t:'GROUP_AT_MESSAGE_CREATE',s:2,d:{id:'ask',group_openid:'G',author:{member_openid:'U'},
    message_scene:{ext:['msg_idx=quote-index']},timestamp:new Date().toISOString(),content:'你好'}});
  await wait(()=>panel.snapshot().counts.sent===1);
  assert.deepEqual(calls,[['/v1/audio/speech','晚上好']]);
  assert.deepEqual(posts.map(p=>p[0]),['/v2/groups/G/files','/v2/groups/G/messages']);
  const upload=posts[0][1],message=posts[1][1];
  assert.equal(upload.file_type,3);
  assert.equal(upload.srv_send_msg,false);
  assert.equal(Buffer.from(upload.file_data,'base64').subarray(1,10).toString(),'#!SILK_V3');
  assert.equal(message.media.file_info,'audio-token');
  assert.equal(message.msg_type,7);
  assert.equal(message.msg_id,'ask');
  assert.deepEqual(message.message_reference,{message_id:'quote-index'});
  assert.equal(message.content,undefined);
});


test('switching QQ proxy transports a real TLS request through CONNECT then retires that tunnel',
  {timeout:10000},async t=>{
  const destination=await localTls(t,(req,res)=>res.end(req.url));
  if(!destination)return;
  const dir=mkdtempSync(join(tmpdir(),'pot-qq-proxy-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'config'));
  const source=fileURLToPath(new URL('../../bin/',import.meta.url));
  for(const path of ['package.json','network'])cpSync(join(source,path),join(dir,'bin',path),{recursive:true});
  symlinkSync(join(source,'node_modules'),join(dir,'bin/node_modules'),'junction');
  const network=await import(pathToFileURL(join(dir,'bin/network/qq.js')).href);
  const proxy=createServer();
  const tunnels=[];
  proxy.on('connect',(req,client,head)=>{
    tunnels.push(req.url);
    const upstream=tcpConnect(destination.server.address().port,'127.0.0.1',()=>{
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if(head.length)upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    client.on('error',()=>upstream.destroy());
    upstream.on('error',()=>client.destroy());
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>proxy.close());
  const url='https://api.bot.qq.com/check';
  const direct=network.qqAgent(url);
  network.saveProxy('http://127.0.0.1:'+proxy.address().port);
  const agent=network.qqAgent(url);
  assert.notEqual(agent,direct);
  const destroy=t.mock.method(agent,'destroy');
  const data=await new Promise((resolve,reject)=>{
    https.get(url,{agent,ca:destination.ca,signal:AbortSignal.timeout(4000)},res=>{
      let body='';
      res.on('data',chunk=>body+=chunk);
      res.on('end',()=>resolve(body));
    }).on('error',reject);
  });
  assert.equal(data,'/check');
  assert.deepEqual(tunnels,['api.bot.qq.com:443']);
  network.saveProxy('direct');
  assert.equal(destroy.mock.callCount(),1);
  assert.equal(network.qqAgent(url),direct);
});

test('QQ controller downloads an offered document only after a receipt and sends a new file without leaking either into the archive',
  {timeout:10000},async t=>{
  const {tool}=await import('./tool-fixtures.mjs');
  const dir=mkdtempSync(join(tmpdir(),'pot-doc-transport-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const events=[],posts=[],prompts=[];
  const server=await localQQ(t,async(req,res)=>{
    if(req.url==='/app/getAppAccessToken')return res.end('{"access_token":"fixture","expires_in":300}');
    if(req.url==='/gateway')return res.end('{"url":"wss://api.bot.qq.com/"}');
    if(req.url.startsWith('/manual.txt')){
      events.push('download');
      assert.equal(req.headers.authorization,undefined);
      return res.end('fixture document body');
    }
    if(req.method!=='POST')return res.end('{}');
    let body='';
    for await (const chunk of req) body+=chunk;
    posts.push(JSON.parse(body));
    const upload=req.url.endsWith('/files');
    events.push(upload?'upload':'message');
    res.end(upload?'{"file_info":"doc-token"}':JSON.stringify({id:'sent-'+posts.length}));
  });
  if(!server)return;
  const ws=new WebSocketServer({server});
  let peer;
  ws.on('connection',socket=>{
    peer=socket;
    socket.on('message',frame=>socket.send(JSON.stringify(JSON.parse(frame).op===2 ?
      {op:0,t:'READY',s:1,d:{session_id:'doc',user:{username:'bot'}}}:{op:11})));
    peer.send(JSON.stringify({op:10,d:{heartbeat_interval:30000}}));
  });
  const config={...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0};
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    const data=JSON.parse(req.content);
    prompts.push(data);
    if (req.role==='interest')return {text:'{"reply":true,"reason":"直接请求"}'};
    if (data.toolFeedback) return {text:'{"text":"已看过"}'};
    if (data.triggerIds[0]==='ask')return tool('document_read',{id:data.documents[0].id});
    return tool('document_create',{title:'日程',format:'csv',content:'date,task\n2026-12-26,fixture-export'});
  }}});
  const panel=new Controller({config,models,allowSend:true,initialUrl:'ws://127.0.0.1:6700/',
    file:join(dir,'admin.local.json')});
  t.after(async()=>{await panel.shutdown();for(const p of ws.clients)p.terminate();ws.close();});
  async function wait(predicate) {
    for(let i=0;i<300 && !predicate();i++)await delay(15);
    assert.ok(predicate());
  }
  await panel.action('qq-connect',{appId:'123',appSecret:'offline'});
  await wait(()=>panel.snapshot().phase==='online');
  await panel.action('qq-access',{groups:['G'],friends:[]});
  await panel.action('send-mode',{enabled:true});
  const push=(s,id,content,attachments=[])=>peer.send(JSON.stringify({op:0,t:'GROUP_AT_MESSAGE_CREATE',s,
    d:{id,group_openid:'G',author:{member_openid:'U'},timestamp:new Date().toISOString(),content,attachments}}));
  push(2,'ask','请看看文件',[{content_type:'text/plain',filename:'manual.txt',url:'https://cdn.qpic.cn/manual.txt?rkey=hidden'}]);
  await wait(()=>panel.snapshot().counts.sent===2);
  push(3,'create','请生成日程文件');
  await wait(()=>panel.snapshot().counts.sent===3);
  assert.deepEqual(events,['message','download','message','upload','message']);
  assert.deepEqual(posts.slice(0,2).map(p=>p.msg_seq),[1,2]);
  assert.equal(posts[2].file_type,4);
  assert.equal(posts[2].file_name,'日程.csv');
  assert.equal(posts[3].media.file_info,'doc-token');
  assert.equal(posts[3].msg_id,'create');
  assert.equal(prompts.find(d=>d.toolFeedback).toolFeedback.data.excerpt,'fixture document body');
  assert.doesNotMatch(JSON.stringify(prompts),/rkey=|cdn.qpic.cn/);
  const messages=panel.chat.archive.page('qq:123:group:G',{});
  assert.doesNotMatch(JSON.stringify([messages,panel.snapshot()]),/fixture document body|fixture-export|doc-token|rkey=hidden/);
  assert.ok(JSON.stringify(messages).includes('file'));
});
