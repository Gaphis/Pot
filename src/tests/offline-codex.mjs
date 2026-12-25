// Child-process fixture. Keep the real Pi runtime and its Codex SSE adapter,
// replace only the wire, and refuse any other outbound transport.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

globalThis.WebSocket = undefined;
Socket.prototype.connect = () => { throw Error('Offline test'); };
globalThis.fetch = async (url, init) => {
  const request = new Request(url, init);
  if (!request.url.endsWith('/codex/responses')) throw Error('Unexpected test request');
  const {input, tools, instructions, prompt_cache_key:id} = request.headers.get('content-encoding') === 'zstd'
    ? JSON.parse(zstdDecompressSync(await request.arrayBuffer())) : await request.json();
  const messages = input.filter(item => item.role === 'user')
    .map(item => typeof item.content === 'string' ? item.content : item.content[0].text);
  const names = [...(tools ?? []), ...input.filter(item=>item.type==='additional_tools').flatMap(item=>item.tools)]
    .map(tool=>tool.name);
  const voice = names.includes('reply_voice');
  // Compare actual SDK payloads without storing system prompts or tool instructions.
  const fingerprint = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const prompt=[instructions,...input.filter(item=>['developer','system'].includes(item.role) && item.type!=='additional_tools')];
  const system=JSON.stringify(prompt).includes('自然回复') ? fingerprint(prompt) : undefined;
  const declarations=fingerprint([tools,...input.filter(item=>item.type==='additional_tools')]);
  appendFileSync(join(process.env.PI_CODING_AGENT_DIR,'requests.jsonl'),JSON.stringify({messages,voice,id,tools:names,system,declarations})+'\n');
  const last = messages.at(-1);
  if (last === 'stall') return new Promise(()=>{});
  if (last === 'peer') await delay(1200);
  const item = voice
    ? {type:'function_call',id:'fc_1',call_id:'call_1',name:'reply_voice',arguments:'{"text":"晚上好"}',status:'completed'}
    : {type:'message',id:'msg_1',role:'assistant',status:'completed',
      content:[{type:'output_text',text:'{"text":"ok"}',annotations:[]}]};
  const events = [
    {type:'response.output_item.added',output_index:0,item:voice?{...item,arguments:''}:{...item,content:[]}},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{id:'resp_1',status:'completed',output:[item],
      usage:{input_tokens:100,output_tokens:5,total_tokens:105,input_tokens_details:{cached_tokens:0}}}},
  ];
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),
    {headers:{'content-type':'text/event-stream'}});
};
