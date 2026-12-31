// Preloaded in test subprocesses. Exercise Pi's actual DeepSeek adapter without network I/O.
if(!process.env.TEST_PI_FILE_AUTH){
  process.env.DEEPSEEK_API_KEY = 'offline-fixture';
  process.env.OPENAI_API_KEY = 'offline-fixture';
}
const failed = new Set();
globalThis.fetch = async (url, options) => {
  const req = new Request(url, options);
  if (req.url==='https://api.deepseek.com/v1/tools/search') {
    if (req.method!=='POST' || req.redirect!=='error' ||
        req.headers.get('authorization') !== 'Bearer offline-fixture') throw Error('Unexpected search request');
    const data=await req.json();
    if (Object.keys(data).sort().join()!=='count,need_content,query' || data.need_content || data.count!==6) {
      throw Error('Unexpected data submitted');
    }
    if (data.query==='no results') return Response.json({results:[]});
    if (data.query==='payment') return Response.json({message:'private balance error'},{status:402});
    return Response.json({results:[
      {title:'Demo update',url:'https://example.org/releases',summary:'The public release is live.',date:'2026-12-10T03:00:00Z'},
      {title:'No local links',url:'http://127.0.0.1/api',snippet:'hidden'},
      {title:'No executable links',url:'javascript:void(0)',snippet:'hidden'},
    ]});
  }
  if (req.url === 'https://api.openai.com/v1/responses') {
    const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item],
        usage: { input_tokens: 100, output_tokens: 15, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 10 },
          output_tokens_details: { reasoning_tokens: 7 }, total_tokens: 115 } } },
    ];
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  }
  if (req.url === 'https://api.deepseek.com/models' && req.method === 'GET') {
    return Response.json({ data: [{ id: 'deepseek-flash' }] });
  }
  if (req.url !== 'https://api.deepseek.com/chat/completions' ||
      req.headers.get('authorization') !== 'Bearer offline-fixture') throw new Error('Unexpected HTTP request');

  const body = await req.json();
  const part = body.messages.at(-1).content;
  if (Array.isArray(part)) {
    const images = part.filter(block => block.type === 'image_url').map(block => block.image_url);
    const expected = process.env.TEST_EXPECTED_IMAGE_HASH.split(',');
    if (images.length !== expected.length || body.messages.length !== 2) throw new Error('Expected original');
    for (const [i,image] of images.entries()) {
      if (image.detail !== 'original') throw new Error('Expected original');
      const hash = (await import('node:crypto')).createHash('sha256')
        .update(Buffer.from(image.url.split(',')[1], 'base64')).digest('hex');
      if (hash !== expected[i]) throw new Error('Unexpected image content');
    }
  }
  const prompt = Array.isArray(part) ? 'vision-data' : part;
  if (prompt.includes('pot-retry-first-503') && !failed.has('one-overload')) {
    failed.add('one-overload');
    return Response.json({error:{message:'fixture unavailable'}},{status:503,headers:{'retry-after-ms':'75'}});
  }
  if (['401', '402', '429', '503'].includes(prompt)) {
    if (failed.has(prompt)) throw new Error('unexpected retry');
    failed.add(prompt);
    return Response.json({ error: { message: 'sensitive error: offline-fixture' } },
      { status: Number(prompt),headers:{'retry-after':prompt==='429'?'2':'172800'} });
  }
  if(prompt==='network-error'){
    const cause=Object.assign(new Error('connect refused'),{code:'ECONNREFUSED'});
    throw new TypeError('fetch failed',{cause});
  }
  if(prompt==='midstream-error'){
    const partial={id:'partial',object:'chat.completion.chunk',created:1,model:body.model,
      choices:[{index:0,finish_reason:null,delta:{role:'assistant',content:'partial'}}]};
    return new Response(`data: ${JSON.stringify(partial)}\n\n`,
      {headers:{'content-type':'text/event-stream'}});
  }
  if (prompt === 'wait') {
    req.signal.throwIfAborted();
    return new Promise((_, reject) => {
      req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
    });
  }
  const stickerReview=prompt==='vision-data' && process.env.TEST_STICKER_REVIEW==='1';
  if (stickerReview) {
    const instructions=part.find(item=>item.type==='text')?.text;
    if (!instructions?.includes('lettering') || !instructions.includes('standalone') ||
        !body.messages[0].content.includes('表情包审核') || /preview-only|fixture-group/i.test(JSON.stringify(body.messages)))
      throw Error('Expected isolated sticker review');
  }
  if (prompt === 'vision-data') body.messages = [];
  let truncated = prompt === 'truncated';
  let content = prompt === 'vision-data' ? 'original received' : prompt === 'Reply only with OK.' ? 'OK' : JSON.stringify(body);
  if(stickerReview) content=JSON.stringify({subject:'白猫',visual:'白猫双爪抬到耳朵上，闭眼摇头',lettering:'不听不听',
    meaning:'开玩笑地拒绝对方的建议',clear:true,standalone:true,safe:true,suitable:true,
    sticker:{reusable:true,mood:'调皮',scene:'朋友提议周末加班时婉拒'}});
  if(Array.isArray(part) && part.some(p=>p.type==='text' && p.text.includes('"stage":"finished"'))) {
    content=JSON.stringify({text:'已结合成图回复'});
  }
  // Structured fixture for a complete host -> bridge -> SDK exchange.
  if (prompt.startsWith('{"previous":')) content = '上次讨论的主题是相机。';
  const structured = prompt.startsWith('{"kind":') || prompt.startsWith('{"messages":') || prompt.startsWith('{"historySummary":');
  if (structured) {
    const data = JSON.parse(prompt);
    const system = body.messages[0].content;
    if (system.includes('自然回复') && body.response_format?.type!=='json_object') {
      const tools=body.tools?.map(t=>t.function?.name);
      const permitted=/^(?:schedule_(?:create|list|cancel|result|update)|history_(?:exact|fuzzy)|topic_summary|group_recap|forward_read|group_activity|verify_public|document_(?:create|read|send)|profile_read|recall_memory|reply_mention)$/;
      if(!tools?.length || !tools.every(name=>permitted.test(name)))
        throw Error('Missing JSON mode or unexpected chat tool');
      for(const name of tools.filter(n=>['profile_read','recall_memory','reply_mention'].includes(n))) {
        const spec=body.tools.find(t=>t.function.name===name).function.parameters;
        const fields={profile_read:'target',recall_memory:'acknowledgement,refs',reply_mention:'source,target,text'};
        if (spec.additionalProperties!==false || Object.keys(spec.properties).sort().join()!==fields[name] ||
            (name==='reply_mention' && !data.mentionOptions?.length))
          throw Error('Unexpected profile or mention declaration');
      }
      for(const name of tools.filter(n=>n.startsWith('document_'))) {
        const spec=body.tools.find(t=>t.function.name===name).function.parameters;
        const fields=name==='document_create'?['content','format','send','title']:
          name==='document_read'?['id','page','query']:['id'];
        if (spec.additionalProperties!==false || Object.keys(spec.properties).sort().join()!==fields.join() ||
            (name!=='document_create' && (!data.documents?.length || !spec.required.includes('id'))))
          throw Error('Invalid document tool declarations');
      }
      if(tools.includes('topic_summary')) {
        const spec=body.tools.find(t=>t.function.name==='topic_summary').function.parameters;
        if (!tools.includes('history_fuzzy') || spec.additionalProperties!==false ||
            Object.keys(spec.properties).sort().join()!=='query,source,terms' ||
            spec.properties.query.type!=='string' || spec.properties.terms.type!=='array' ||
            spec.properties.source.pattern!=='^T[a-f0-9]{8}-[1-8]$')
          throw Error('Invalid topic summary declaration');
      }
      if(tools.includes('history_exact') || tools.includes('history_fuzzy')) {
        const schema=name=>body.tools.find(t=>t.function.name===name)?.function.parameters;
        const exact=schema('history_exact');
        if(!['from','to'].every(k=>exact?.required.includes(k)) || exact.required.includes('sender') ||
            exact.properties.sender?.type!=='string' || exact.additionalProperties!==false ||
            !schema('history_fuzzy')?.required.includes('query') || schema('history_exact').properties.groupId)
          throw Error('Invalid history tool declarations');
      }
    }
    if(data.messages)data.triggers=data.messages.filter(m=>data.triggerIds.includes(m.id));
    if (system.includes('自然回复') && data.triggers[0].text === 'truncate-main') truncated = true;
    if ((data.messages ?? data.recent).some(m => m.text === 'receive-only')) throw new Error('Unexpected passive history');
    if (system.includes('判断是否适合')) content = JSON.stringify({ reply: true, needRag: false });
    if (system.includes('自然回复')) content = JSON.stringify({ text: 'PI ' + data.triggers.at(-1).text });
  }
  const cached = prompt === 'cache-hit' || structured;
  const chunk = {
    id: 'test', object: 'chat.completion.chunk', created: 1, model: body.model,
    choices: [{ index: 0, finish_reason: truncated ? 'length' : 'stop', delta: {
      role: 'assistant', reasoning_content: 'private reasoning',
      content,
    } }],
    usage: prompt === 'no-usage' ? undefined : {
      prompt_tokens: 8, completion_tokens: 1, total_tokens: 9,
      ...(cached || prompt === 'cache-miss'
        ? { prompt_cache_hit_tokens: cached ? 6 : 0, prompt_cache_miss_tokens: cached ? 2 : 8 } : {}),
    },
  };
  if(prompt==='schedule-tool-fixture'){
    const names=body.tools?.map(t=>t.function.name);
    if(names?.join(',')!=='schedule_create,schedule_list')throw Error('Expected initial scheduling tools.');
    const args={source:0,kind:'reminder',when:{at:'2030-04-19 07:00'},text:'该浇花啦'};
    chunk.choices=[{index:0,finish_reason:'tool_calls',delta:{role:'assistant',tool_calls:[
      {type:'function',index:0,id:'call_timer',function:{name:'schedule_create',arguments:JSON.stringify(args)}}
    ]}}];
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } });
};
