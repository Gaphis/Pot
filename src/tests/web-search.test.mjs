import test from 'node:test';
import assert from 'node:assert/strict';
import {PiProvider} from '../../bin/harness/pi-provider.js';
import {WebLookup} from '../../bin/harness/web.js';
import {requestSchema} from '../../bin/bridge/protocol.js';

function client(t,enabled=true) {
  const env={...process.env};
  try {
    process.env.NODE_OPTIONS='--import='+new URL('./offline-http.mjs',import.meta.url).href;
    process.env.POT_PI_BRIDGE=new URL('../../bin/bridge/bridge.js',import.meta.url).pathname;
    const pi=new PiProvider({deepseek:enabled,openai:false});
    t.after(()=>pi.close());
    return pi;
  }finally{
    for(const k of ['NODE_OPTIONS','POT_PI_BRIDGE']){
      if(env[k]===undefined)delete process.env[k];
      else process.env[k]=env[k];
    }
  }
}

test('DeepSeek search uses only the short query, validates results and shares the serial bridge',async t=>{
  const pi=client(t);
  const logs=[];
  const web=new WebLookup(pi);
  const ask=q=>web.run(q,AbortSignal.timeout(6000),x=>logs.push(x));
  const first=await ask('Official release');
  assert.equal(first.status,'found');
  assert.equal(first.sources.length,1);
  assert.equal(first.sources[0].site,'example.org');
  assert.equal(first.sources[0].date,'2026-12-10');
  assert.equal((await ask('no results')).status,'empty');
  await assert.rejects(ask('payment'),{code:'INSUFFICIENT_BALANCE'});
  assert.equal(logs[2].code,'INSUFFICIENT_BALANCE');
  assert.doesNotMatch(JSON.stringify(logs),/private balance|offline-fixture/);
  assert.deepEqual(web.stats,{calls:3,found:1,empty:1,failed:1,blocked:0});
});

test('unsafe queries and unknown tools are not sent, cancelled queries cannot start',async t=>{
  const pi=client(t,false);
  const web=new WebLookup(pi);
  for(const query of ['  ','q'.repeat(181),'@someone','https://example.com/a?token=abc',
    'secret=hidden','group 123456789','test\nsecond line']){
    const res=await web.run(query,AbortSignal.timeout(4000),log=>assert.equal(log.query,''));
    assert.equal(res.status,'blocked');
    assert.equal(requestSchema.safeParse({id:'1',method:'search',params:{query}}).success,false);
  }
  assert.equal(web.stats.calls,0);
  await assert.rejects(pi.search('Ordinary topic',AbortSignal.timeout(4000)),{code:'DISABLED'});
  await assert.rejects(pi.search('Cancelled topic',AbortSignal.abort()),{name:'AbortError'});
});
