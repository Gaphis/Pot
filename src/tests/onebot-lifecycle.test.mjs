import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { initialOneBotUrl, OneBotConnection } from '../../bin/admin/transport/onebot.js';
import { Controller } from '../../bin/admin/controller.js';
import { configSchema } from '../../bin/harness/contracts.js';
import { QQGateway } from '../../bin/plugin/qq/gateway.js';
import { directRouter } from './role-fixtures.mjs';

const workspace=mkdtempSync(join(tmpdir(),'pot-onebot-lifecycle-'));
after(()=>rmSync(workspace,{recursive:true,force:true}));
let serial=0;
const nextFile=name=>join(workspace,name+'-'+(++serial)+'.json');

function fixture(file) {
  const records=[],disconnects=[];
  let onebot;
  const link={
    state:{phase:'idle',detail:'',requireIdle(){},scheduleRetry(){},online(){},stop(){}},
    events:{record:(...row)=>records.push(row),changed(){}},
    access:{official:false,resume(){},sending:false},
    chat:{history:undefined},
    async disconnect(reason,resume){
      disconnects.push([reason,!!resume]);
      onebot.close();
    },
  };
  onebot=new OneBotConnection(link,file,'ws://127.0.0.1:6700/');
  return {onebot,records,disconnects};
}

test('malformed optional OneBot files are preserved and fall back to loopback settings',()=>{
  const defaults=nextFile('defaults'),prefs=nextFile('prefs');
  writeFileSync(defaults,'{"url":"wss://remote.invalid/"}');
  writeFileSync(prefs,'{"private":"do-not-overwrite"');
  const warnings=[];
  const warn=console.warn;
  console.warn=value=>warnings.push(value);
  let url;
  try {url=initialOneBotUrl(defaults);} finally {console.warn=warn;}
  assert.equal(url,'ws://127.0.0.1:6700/');
  const {onebot,records}=fixture(prefs);
  assert.deepEqual(onebot.prefs,{mode:'forward',url,groups:[],friends:[]});
  assert.equal(readFileSync(prefs,'utf8'),'{"private":"do-not-overwrite"');
  assert.match(records[0][2],/保留原文件/);
  assert.equal(warnings.length,1);
  onebot.configure({mode:'forward',url,groups:['22'],friends:[],token:''},false);
  assert.deepEqual(JSON.parse(readFileSync(prefs,'utf8')),{mode:'forward',url,groups:['22'],friends:[]});
});

test('a malformed OneBot preference file cannot block an independent QQ session',async t=>{
  const file=nextFile('qq-with-bad-onebot');
  const malformed='{"onebot-private":"preserve"';
  writeFileSync(file,malformed);
  const {personaFile,...defaults}=JSON.parse(readFileSync(
    new URL('../../config/harness.defaults.json',import.meta.url),'utf8'));
  const config=configSchema.parse({...defaults,persona:'fixture'});
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;});
  const panel=new Controller({
    config,file,models:directRouter(config),allowSend:false,
    initialUrl:'ws://127.0.0.1:6700/',perPeer:true,
  });
  t.after(()=>panel.shutdown());
  assert.equal(readFileSync(file,'utf8'),malformed);
  assert.ok(panel.snapshot().entries.log.some(row=>row.text.includes('OneBot 本机配置无法读取')));
  await panel.action('qq-connect',{appId:'123',appSecret:'fixture-only'});
  hooks.online('QQ fixture');
  assert.equal(panel.snapshot().phase,'online');
  assert.equal(panel.snapshot().official,true);
  assert.equal(readFileSync(file,'utf8'),malformed);
});

test('a closing OneBot socket during account probes fails once without a synchronous escape',async()=>{
  for(const mode of ['throw','callback']) {
    const file=nextFile(mode);
    const {onebot,disconnects}=fixture(file);
    onebot.configure({mode:'reverse',url:'ws://127.0.0.1:6700/',groups:['22'],friends:[],token:'fixture'},true);
    let calls=0;
    const socket=Object.assign(new EventEmitter(),{
      readyState:1,
      send(_line,done){
        calls++;
        if(mode==='throw')throw new Error('socket closing');
        done(new Error('socket closing'));
      },
      terminate(){this.readyState=3;},
    });
    assert.doesNotThrow(()=>onebot.attach(socket));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,1);
    assert.deepEqual(disconnects,[['协议端在账号检查期间断开。',true]]);
    assert.equal(existsSync(file),true);
  }
});
