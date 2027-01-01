// Child-process fixture. Keep the real Pi runtime and its Codex SSE adapter,
// replace only the wire, and refuse any other outbound transport.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const rejected=new Set();
globalThis.WebSocket = undefined;
Socket.prototype.connect = () => { throw Error('Offline test'); };
globalThis.fetch = async (url, init) => {
  const request = new Request(url, init);
  if (!request.url.endsWith('/codex/responses')) throw Error('Unexpected test request');
  const {input, tools, instructions, prompt_cache_key:id,model,reasoning} = request.headers.get('content-encoding') === 'zstd'
    ? JSON.parse(zstdDecompressSync(await request.arrayBuffer())) : await request.json();
  const recording=input.flatMap(row=>Array.isArray(row.content)?row.content:[]).find(part=>part.type==='input_audio');
  const speech=recording ? {model,level:reasoning?.effort,
    wave:recording.audio_url?.startsWith('data:audio/wav;base64,UklGR'),bytes:Buffer.from(recording.audio_url.split(',')[1],'base64').length} : undefined;
  const messages = input.filter(item => item.role === 'user')
    .map(item => typeof item.content === 'string' ? item.content : item.content[0].text);
  const names = [...(tools ?? []), ...input.filter(item=>item.type==='additional_tools').flatMap(item=>item.tools)]
    .map(tool=>tool.name);
  const voice = names.includes('reply_voice');
  const taskTrace=messages.at(-1)==='task-loop-fixture'
    ? input.filter(i=>i.type==='function_call'||i.type==='function_call_output').map(i=>i.type) : undefined;
  // Compare actual SDK payloads without storing system prompts or tool instructions.
  const fingerprint = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const prompt=[instructions,...input.filter(item=>['developer','system'].includes(item.role) && item.type!=='additional_tools')];
  const system=JSON.stringify(prompt).includes('自然回复') ? fingerprint(prompt) : undefined;
  const declarations=fingerprint([tools,...input.filter(item=>item.type==='additional_tools')]);
  const firstUser=input.findIndex(item=>item.role==='user');
  const lastUser=input.findLastIndex(item=>item.role==='user');
  const lastHistory=input.findLastIndex((item,index)=>item.role==='user' && index<lastUser);
  const toolAt=input.findIndex(item=>item.type==='additional_tools');
  const historyHead=fingerprint([instructions,tools,input.slice(0,lastHistory<0 ? lastUser : lastHistory+1)]);
  appendFileSync(join(process.env.PI_CODING_AGENT_DIR,'requests.jsonl'),JSON.stringify({messages,voice,id,taskTrace,tools:names,system,declarations,speech,
    historyHead,toolAt,firstUser,lastUser,tailTools:lastHistory>=0 && toolAt>lastHistory && toolAt<lastUser && !tools?.length})+'\n');
  const last = messages.at(-1);
  const apiFailure=last.match(/pot-api-error-(retry|paid|partial|unknown)/)?.[1];
  if (apiFailure && !rejected.has(apiFailure)) {
    rejected.add(apiFailure);
    const events=[{type:'response.created',response:{id:'fixture',output:[]}},
      {type:'response.queued',response:{id:'fixture',output:[]}}];
    if (apiFailure==='partial') events.push({type:'response.output_text.delta',delta:'partial'});
    events.push({type:'response.failed',response:{id:'fixture',status:'failed',
      error:{code:apiFailure==='unknown'?'invalid_request_error':'api_error',message:'private fixture error: connection closed'},
      ...(apiFailure==='paid' && {usage:{input_tokens:12,output_tokens:0,total_tokens:12,
        input_tokens_details:{cached_tokens:4}}})}});
    return new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''),
      {headers:{'content-type':'text/event-stream'}});
  }
  if (last.includes('pot-codex-first-429') && !rejected.has('429')) {
    rejected.add('429');
    return Response.json({error:{message:'do not expose fixture details'}},
      {status:429,headers:{'Retry-After':'1'}});
  }
  if (last === 'stall') return new Promise(()=>{});
  if (last === 'peer') await delay(1200);
  const item = taskTrace?.length===0
    ? {type:'function_call',id:'fc_1',call_id:'call_1',name:'op_0',arguments:'{"q":"data"}',status:'completed'}
    : voice
    ? {type:'function_call',id:'fc_1',call_id:'call_1',name:'reply_voice',arguments:'{"text":"晚上好"}',status:'completed'}
    : {type:'message',id:'msg_1',role:'assistant',status:'completed',
      content:[{type:'output_text',text:speech?'转写测试结果':'{"text":"ok"}',annotations:[]}]};
  const stageFixture=last.match(/pot-stage-(gate|main)-(single|mixed|broken|partial|empty|progress)/);
  const mode=stageFixture?.[2];
  const partial=(mode==='partial'||mode==='empty')&&!rejected.has(mode);
  if (partial) rejected.add(mode);
  const finalText=partial ? mode==='empty'?'':'{"reply":' : mode==='broken' ? 'not json' :
    stageFixture?.[1]==='gate'?'{"reply":true,"reason":"直接请求","interestScore":9}':'{"text":"verified"}';
  const finalItem={...item,phase:'final_answer',content:[{type:'output_text',text:finalText,annotations:[]}]};
  const progress={...item,id:'msg_0',phase:'commentary',content:[{type:'output_text',text:'正在检查进度',annotations:[]}]};
  const output=stageFixture ? mode==='progress'?[progress]:mode==='mixed'||mode==='broken'?[progress,finalItem]:[finalItem]
    : names.includes('reply_sticker') && !voice && last.includes('mixed-sticker-fixture')
    ? [{...item,id:'msg_0',phase:'commentary',content:[{type:'output_text',text:'正在选择工具',annotations:[]}]},
      {...item,phase:'final_answer',content:[{type:'output_text',text:'真的服了🤦‍♂️',annotations:[]}]},
      {type:'function_call',id:'fc_2',call_id:'call_2',name:'reply_sticker',arguments:'{"mood":"无语"}',status:'completed'}]
    : [item];
  const events = [
    ...output.flatMap((part,output_index)=>[
      {type:'response.output_item.added',output_index,item:part.type==='function_call'?{...part,arguments:''}:{...part,content:[]}},
      {type:'response.output_item.done',output_index,item:part},
    ]),
    {type:partial?'response.incomplete':'response.completed',response:{id:'resp_1',status:partial?'incomplete':'completed',output,
      ...(partial && {incomplete_details:{reason:'max_output_tokens'}}),
      usage:{input_tokens:100,output_tokens:5,total_tokens:105,input_tokens_details:{cached_tokens:0},
        ...(last.includes('explicit-zero-reasoning') && {output_tokens_details:{reasoning_tokens:0}})}}},
  ];
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),
    {headers:{'content-type':'text/event-stream'}});
};
