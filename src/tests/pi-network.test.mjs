import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn,execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {piEnvironment,parsePiProxy} from '../../bin/plugin/bridge/pi/network.js';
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
  process.env.POT_PI_NETWORK='inherit';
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

test('blank proxy values fall through to uppercase and ALL_PROXY without discarding exclusions',async()=>{
  const {proxyEnvironment,readProxyEnvironment}=await import('../../bin/shared/proxy-env.js');
  const env={http_proxy:' ',HTTP_PROXY:' http://plain ',https_proxy:'',HTTPS_PROXY:' https://secure ',
    all_proxy:'\t',ALL_PROXY:' socks5h://proxy ',no_proxy:'',NO_PROXY:' skip.invalid '};
  assert.deepEqual(readProxyEnvironment(env),{httpProxy:'http://plain',httpsProxy:'https://secure',noProxy:'skip.invalid'});
  assert.equal(proxyEnvironment({...env,HTTPS_PROXY:' '}).httpsProxy,'socks5://proxy');
  assert.equal(readProxyEnvironment({...env,HTTPS_PROXY:' '}).httpsProxy,'socks5h://proxy');
});

test('Pi startup overrides inherited proxies without changing the host, and direct suppresses SDK fallback',async t=>{
  const parent={...process.env,http_proxy:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',
    ALL_PROXY:'http://127.0.0.1:1',no_proxy:'*',NO_PROXY:'*',ONEBOT_ACCESS_TOKEN:'fixture'};
  const proxy=createServer();
  const hits=[];
  proxy.on('connect',(req,socket)=>{
    hits.push(req.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>proxy.close());
  const url='http://127.0.0.1:'+proxy.address().port;
  assert.equal(piEnvironment(parent,'inherit').https_proxy,parent.https_proxy);
  assert.equal(piEnvironment(parent,'inherit').ONEBOT_ACCESS_TOKEN,undefined);
  assert.throws(()=>piEnvironment(parent,null));
  assert.throws(()=>parsePiProxy('https://name:private@localhost:8080'));
  assert.equal(parsePiProxy('https://localhost:8080/'),'https://localhost:8080');
  const entry=new URL('../../bin/bridge/pi-network.js',import.meta.url).href;
  for(const mode of [url,'direct']){
    const env=piEnvironment(parent,mode);
    const child=spawn(process.execPath,['--input-type=module','-e',[
      'import {configurePiNetwork} from '+JSON.stringify(entry)+';',
      'configurePiNetwork({getGlobalSettings:()=>({httpProxy:'+JSON.stringify(url)+'}),getHttpIdleTimeoutMs:()=>3000});',
      'if (process.env.POT_PI_NETWORK==="direct") {',
      ' if(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || process.env.NO_PROXY!=="*") process.exitCode=1;',
      '} else await fetch("https://pot-test.invalid/",{signal:AbortSignal.timeout(3000)}).catch(()=>{});',
    ].join('\n')],{env,stdio:'ignore'});
    assert.equal((await once(child,'close'))[0],0);
    assert.deepEqual(hits,['pot-test.invalid:443']);
  }
  assert.equal(parent.http_proxy,'http://127.0.0.1:1');
  assert.equal(parent.no_proxy,'*');
});

test('standalone Pi networking and CLI use local settings without a shell launcher',async t=>{
  const root=fileURLToPath(new URL('../../',import.meta.url));
  const cwd=mkdtempSync(root+'bin/pi network ');
  t.after(()=>rm(cwd,{force:true,recursive:true}));
  const pkg=cwd+'/bin/node_modules/@earendil-works/pi-coding-agent';
  for (const path of ['bin/shared','bin/bridge','bin/plugin/bridge/pi/worker','config']) mkdirSync(cwd+'/'+path,{recursive:true});
  mkdirSync(pkg,{recursive:true});
  for (const file of ['bridge/pi-cli.js','bridge/pi-network.js','plugin/bridge/pi/worker/pi-cli.js',
    'plugin/bridge/pi/worker/pi-network.js','plugin/bridge/pi/network.js','shared/proxy-env.js'])
    copyFileSync(root+'bin/'+file,cwd+'/bin/'+file);
  writeFileSync(cwd+'/bin/package.json','{"type":"module"}');
  writeFileSync(pkg+'/package.json','{"bin":{"pi":"cli.mjs"}}');
  writeFileSync(pkg+'/cli.mjs','console.log(JSON.stringify([process.argv.slice(2),process.env.HTTPS_PROXY]))');
  const fixed='http://127.0.0.1:7890';
  const env={...process.env,HTTP_PROXY:'http://127.0.0.1:2',https_proxy:'http://127.0.0.1:2'};
  delete env.POT_PI_NETWORK;
  const run=script=>JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',script],{cwd,env,encoding:'utf8'}));
  for (const proxy of [fixed,'direct']) {
    writeFileSync(cwd+'/config/pi-network.local.json',JSON.stringify({proxy}));
    const expected=proxy==='direct'?'':fixed;
    const args=['auth','check','--provider','literal & arguments'];
    assert.deepEqual(run("import {runPiCli} from './bin/bridge/pi-cli.js';process.exitCode=runPiCli("+JSON.stringify(args)+");"),[args,expected]);
    assert.deepEqual(run("import {configurePiNetwork} from './bin/bridge/pi-network.js';"+
      "configurePiNetwork();console.log(JSON.stringify([process.env.HTTP_PROXY,process.env.HTTPS_PROXY]));"),[expected,expected]);
  }
});
