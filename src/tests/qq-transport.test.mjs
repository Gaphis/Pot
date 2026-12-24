import assert from 'node:assert/strict';
import { localTls } from './local-tls.mjs';
import { createRequire } from 'node:module';
import https from 'node:https';
import tls from 'node:tls';
import { test } from 'node:test';
import { imageLimit } from '../../bin/bridge/image-file.js';
import { qqAgent, probeQQ, protocolEnv } from '../../bin/network/qq.js';
import { downloadImage } from '../../bin/plugin/qq/images.js';
import { QQGateway } from '../../bin/plugin/qq/gateway.js';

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

test('QQ child environment removes inherited provider keys and inherited proxy credentials',()=>{
  const parent={DEEPSEEK_API_KEY:'fake',OPENAI_API_KEY:'fake',ONEBOT_ACCESS_TOKEN:'fake',
    HTTPS_PROXY:'http://fake@127.0.0.1',npm_config_proxy:'fake',ALL_PROXY:'fake',LANG:'zh_CN'};
  const result=protocolEnv(parent);
  assert.equal(result.LANG,'zh_CN');
  assert.doesNotMatch(JSON.stringify(result),/fake/);
  assert.equal(parent.OPENAI_API_KEY,'fake');
});
