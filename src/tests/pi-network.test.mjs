import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {configurePiNetwork} from '../../bin/bridge/pi-network.js';
import {getGlobalDispatcher,setGlobalDispatcher} from '../../bin/node_modules/undici/index.js';

test('Pi SDK fetch uses the WSL HTTP proxy, honors NO_PROXY and keeps loopback traffic local',async t=>{
  const saved={...process.env};
  const previous=getGlobalDispatcher();
  const hits=[];
  const proxy=createServer();
  proxy.on('connect',(req,socket)=>{
    hits.push(req.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  const local=createServer((req,res)=>res.end('direct'));
  for(const server of [proxy,local]){
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
  }
  t.after(()=>{
    setGlobalDispatcher(previous);
    for(const k of Object.keys(process.env))if(!Object.hasOwn(saved,k))delete process.env[k];
    Object.assign(process.env,saved);
  });
  const url='http://127.0.0.1:'+proxy.address().port;
  for(const key of Object.keys(process.env))if(/^(https?|all|no)_proxy$/i.test(key))delete process.env[key];
  process.env.https_proxy=url;
  process.env.http_proxy=url;
  process.env.no_proxy='example.invalid';
  configurePiNetwork();
  await assert.rejects(fetch('https://target.invalid/',{signal:AbortSignal.timeout(2000)}));
  assert.deepEqual(hits,['target.invalid:443']);
  assert.equal(await (await fetch('http://127.0.0.1:'+local.address().port)).text(),'direct');
  assert.ok(process.env.NO_PROXY.includes('example.invalid'));
  assert.equal(hits.length,1);
  await getGlobalDispatcher().close();
  delete process.env.http_proxy;delete process.env.https_proxy;
  delete process.env.HTTP_PROXY;delete process.env.HTTPS_PROXY;
  configurePiNetwork({getGlobalSettings:()=>({httpProxy:url}),getHttpIdleTimeoutMs:()=>3000});
  await assert.rejects(fetch('https://settings.invalid/',{signal:AbortSignal.timeout(2000)}));
  assert.equal(hits.at(-1),'settings.invalid:443');
  await getGlobalDispatcher().close();
});
