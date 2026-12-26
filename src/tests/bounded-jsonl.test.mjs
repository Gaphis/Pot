import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable, Writable } from 'node:stream';
import { boundedJsonLines, BoundedJsonlWriter, leadingJsonId } from '../../bin/shared/bounded-jsonl.js';

test('bounded JSONL preserves UTF-8 and CRLF, discards oversized bodies and resumes at the next line',async()=>{
  const first='{"id":"请求-一","text":"晚霞🌆"}';
  const limit=Buffer.byteLength(first);
  const exact='x'.repeat(limit);
  const oversized='{"id":"oversize","data":"'+'界'.repeat(40)+'"}';
  const bytes=Buffer.from(first+'\r\n'+exact+'\r\n'+oversized+'\n{"id":"next"}\n');
  const input=Readable.from([bytes.subarray(0,17),bytes.subarray(17,43),bytes.subarray(43)]);
  const frames=[];
  for await(const frame of boundedJsonLines(input,limit))frames.push(frame);
  assert.deepEqual(frames.slice(0,2),[
    {oversized:false,line:first},{oversized:false,line:exact},
  ]);
  assert.equal(frames[2].oversized,true);
  assert.equal(leadingJsonId(frames[2].prefix),'oversize');
  assert.deepEqual(frames[3],{oversized:false,line:'{"id":"next"}'});
});

test('bounded JSONL recovers escaped IDs and serializes writes with backpressure',async()=>{
  const chunks=[];
  let active=0,maxActive=0;
  const output=new Writable({highWaterMark:1,write(chunk,encoding,done){
    active++;maxActive=Math.max(maxActive,active);
    setImmediate(()=>{chunks.push(Buffer.from(chunk));active--;done();});
  }});
  const writer=new BoundedJsonlWriter(output,64);
  const writes=await Promise.all([
    writer.write({id:'一',value:'甲'}),writer.write({id:'二',value:'乙'}),
    writer.write({id:'too-big',value:'x'.repeat(80)}),
  ]);
  await writer.idle();
  output.end();
  assert.deepEqual(writes,[true,true,false]);
  assert.equal(maxActive,1);
  assert.deepEqual(Buffer.concat(chunks).toString('utf8').trim().split('\n').map(JSON.parse),[
    {id:'一',value:'甲'},{id:'二',value:'乙'},
  ]);
  assert.equal(leadingJsonId('{"id":"\\u8bf7\\u6c42-1","data":'), '请求-1');
  assert.equal(leadingJsonId('{"data":1,"id":"late"'),undefined);
});

test('bounded JSONL keeps constant chunk metadata for one-byte streams and recovers after discard',async()=>{
  const value='{"id":"tiny","data":"'+'x'.repeat(80)+'"}\n{"id":"ok"}\n';
  const input=Readable.from([...Buffer.from(value)].map(byte=>Buffer.from([byte])));
  const frames=[];
  for await(const frame of boundedJsonLines(input,32))frames.push(frame);
  assert.equal(frames[0].oversized,true);
  assert.equal(leadingJsonId(frames[0].prefix),'tiny');
  assert.deepEqual(frames[1],{oversized:false,line:'{"id":"ok"}'});
});
