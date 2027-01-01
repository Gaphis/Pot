import { $,element } from './dom.js';

const features={
  chat:{name:'对话与门控',icon:'chat',title:'对话节奏与判断',description:'调整消息合并、接话判断、回复与出站检查。',
    roles:{main:'主回复',interest:'兴趣门控',outbound:'出站检查',personality:'人格更新'},
    tools:['reply_mention','group_activity','forward_read'],settings:['timing'],related:['interest','兴趣阈值']},
  images:{name:'图片与绘图',icon:'image',title:'识图、补查与绘图',description:'分别选择图片摘要、原图核对和绘图使用的服务。',
    roles:{vision:'图片摘要',detail:'原图补查',draw:'普通绘图'},tasks:['image','detail'],
    tools:['inspect_image','draw','reply_sticker'],settings:['drawing','originals'],related:['draw','绘图授权']},
  speech:{name:'语音',icon:'mic',title:'语音收发',description:'收到语音时转写为文字。发送语音时由本机合成服务朗读回复。',
    roles:{stt:'转写插件的模型',main:'回复决策'},tasks:['audio'],tools:['reply_voice'],settings:['voice']},
  web:{name:'联网与卡片',icon:'globe',title:'搜索、网页与分享链接',description:'主模型决定何时搜索。联网模型负责查找和归纳。',
    roles:{web:'联网检索'},tasks:['card'],tools:['web_research','verify_public','parse_share_card'],settings:['search','qqCards']},
  files:{name:'文档',icon:'layers',title:'附件读取与文件生成',description:'只有当前会话中本人提供的文件可以读取。生成的文件仅能发回原会话。',
    roles:{main:'文档问答与生成'},tasks:['document'],tools:['document_read','document_create','document_send']},
  memory:{name:'记忆与检索',icon:'search',title:'记忆与群消息检索',description:'管理画像更新、历史查找、近期原话和上下文压缩。',
    roles:{memory:'画像与记忆',rag:'检索排序',compact:'门控压缩',mainCompact:'主回复压缩'},
    tools:['history_exact','history_fuzzy','topic_summary','group_recap','recall_memory','profile_lookup','profile_read'],settings:['history'],related:['sessions','成员画像']},
  workers:{name:'后台任务',icon:'layers',title:'后台任务与 MCP',description:'主回复只选择任务类型。工具目录、参数和中间结果仅在后台使用。',
    roles:{task:'任务执行与工具选择'},tools:['delegate_task','task_control'],settings:['background']},
  tasks:{name:'定时任务',icon:'clock',title:'定时任务',description:'群友只能管理本人在当前会话创建的任务。已创建的任务按原计划执行。',
    roles:{main:'任务编排与执行'},tools:['page_watch','schedule_create','schedule_list','schedule_update','schedule_cancel','schedule_result'],related:['tasks','任务列表']},
};
const port=['本机端口',1,65535];
const editors={
  qqCards:['官方 QQ 消息卡片','未开通原生 Markdown 权限时关闭此项，群用量报告将使用图片或纯文本。',{
    qqMarkdownCards:['发送原生 Markdown 卡片','check'],
  }],
  voice:['发送语音 · TTS','服务须运行在 127.0.0.1。修改默认协议后，工具供应方选择“默认”即可跟随。',{
    enabled:['启用本机语音合成','check'],provider:['默认协议',[]],port,
    voice:['音色 ID','text'],model:['兼容接口模型','text'],timeoutSeconds:['合成超时（秒）',1,180],
  }],
  search:['SearXNG','启用后可在工具的执行服务中选择 SearXNG。本机服务需要开启 JSON 输出。',{
    enabled:['启用本机搜索','check'],port,
  }],
  originals:['原图存储','存储达到容量后优先淘汰最久未使用的原图。保留时间从入库起算。',{
    maxMiB:['容量（MiB）',32,4096],hours:['最长保留（小时）',1,168],
  }],
  drawing:['绘图队列','等待队列与发起绘图的冷却时间。',{
    maxWaiting:['最大等待数',0,100],cooldownSeconds:['冷却（秒）',0,3600],
  }],
  background:['后台并发与接单','普通后台包括查图、查记忆、画像刷新和定时 Agent。外部任务单独调度。自动识图与语音转写共用媒体并发。自动更新不计入委派总数。同一会话的普通和外部任务依次执行。调低上限不会中断已接任务。',{
    parallel:['普通后台并发',1,8],external:['外部任务并发',1,8],media:['媒体预处理并发',1,4],
    maxJobs:['委派总上限（含回执和排队）',1,128],maxPerGroup:['每会话委派上限',1,128],
    maxWaiting:['每类委派最多等待数',0,128],connections:['外部连接总上限',1,64],
    perService:['每个服务连接上限',1,64],reuseTurns:['复用摘要最多连续任务数',1,128],
  }],
  timing:['消息窗口与重试','更改应用于后续的消息窗口和模型请求。',{
    directWindowMs:['同人补充窗口（毫秒）',0,60000],maxDirectWaitMs:['补充最长等待（毫秒）',1,60000],
    windowMs:['群消息静默时间（毫秒）',1,60000],maxWaitMs:['群消息最长等待（毫秒）',1,300000],
    maxBatch:['每批消息数',1,64],timeoutMs:['模型请求超时（毫秒）',1,300000],
    connectionTimeoutMs:['连接与首响应超时（毫秒）',1,300000],
    gateOutputRetries:['门控校验重试',0,3],outputRetries:['其他输出重试',0,3],connectionRetries:['连接重试',0,3],
  }],
  history:['历史窗口','旁观原文最多 8 条。指定的引用链单独保留，不受旁观时长限制。',{
    main:['主回复（KiB）',0,4096],interest:['兴趣门控（KiB）',0,4096],
    ambient:['旁观原文（KiB，0 关闭）',0,16],ambientMinutes:['旁观时长（分钟）',1,30],
  }],
};

function editor(id,act,definition=editors[id]) {
  const [title,hint,schema]=definition;
  const form=element('form','','card featureForm');
  const head=element('div','','cardTitle'),status=element('span','','chip end');
  head.append(element('h2',title),status);
  const fields=element('div','','featureFields'),controls={};
  for(const [key,[label,type,max,step]] of Object.entries(schema)) {
    const line=element('label',label);
    const input=element(Array.isArray(type)?'select':'input','');
    input.id='setting-'+id+'-'+key;
    if(Array.isArray(type)) {
      for(const value of type) input.append(element('option',value));
    } else if (type==='check') input.type='checkbox';
    else if (type==='text') {input.type='text';input.maxLength=key==='voice'?64:128;input.autocomplete='off';}
    else {
      input.type='number';input.required=true;input.min=String(type);input.max=String(max);input.step=String(step??1);
    }
    line.append(input);
    fields.append(line);
    controls[key]=input;
  }
  const actions=element('div','','actions'),save=element('button','保存','primary'),reset=element('button','还原','outline');
  save.type='submit';reset.type='button';actions.append(save,reset);
  form.append(head,element('p',hint,'hint'),fields,actions);
  $('featureEditors').append(form);
  let current,signature,dirty=false;
  const protocol=()=>current.protocols?.find(p=>p.id===controls.provider.value);
  function show(){
    dirty=false;
    signature=current.version;
    fields.hidden=actions.hidden=!!current.invalid;
    status.textContent=current.invalid?'本机配置无效':current.pending?'等待重启':current.restart?'重启后生效':'即时生效';
    save.disabled=reset.disabled=true;
    if(current.invalid) return;
    if (id==='voice') {
      const protocols=current.protocols??[{id:current.values.provider}];
      controls.provider.replaceChildren(...protocols.map(p=>element('option',p.id)));
    }
    for(const [name,input] of Object.entries(controls)) {
      if(input.type==='checkbox') input.checked=current.values[name];
      else input.value=String(current.values[name]??'');
    }
    if (id==='voice') {
      controls.model.disabled=!protocol()?.usesModel;
      controls.provider.onchange=()=>{
        controls.model.disabled=!protocol()?.usesModel;
        const saved=current.profiles?.[controls.provider.value];
        controls.port.value=String(saved?.port ?? protocol()?.defaultPort ?? '');
        controls.voice.value=saved?.voice??'';
        controls.model.value=saved?.model??'';
      };
    }
  }
  reset.onclick=show;
  form.oninput=form.onchange=()=>{
    if (id==='voice') controls.model.disabled=!protocol()?.usesModel;
    dirty=true;
    reset.disabled=false;
    save.disabled=current.version!==signature;
    status.textContent=save.disabled?'设置已变更，请还原':'未保存';
  };
  form.onsubmit=async e=>{
    e.preventDefault();
    if (save.disabled) return;
    const values=Object.fromEntries(Object.entries(controls).map(([key,input])=>[key,
      input.type==='checkbox'?input.checked:input.type==='number'?Number(input.value):input.value.trim()]));
    save.disabled=true;
    if (await act('feature-settings',{key:id,version:signature,values},current.restart?'已保存，下次重启生效':'已保存并生效')) show();
    else save.disabled=current.version!==signature;
  };
  return (data,visible)=>{
    current=data?.[id];
    form.hidden=!current||!visible;
    if (!current || signature===current.version && !current.invalid) return;
    if (!dirty) show();
    else { status.textContent='设置已变更，请还原';save.disabled=true; }
  };
}

export function featurePage(client,pi,tools,content) {
  let active='images',latest,modelKey;
  const forms=Object.entries(editors).map(([name])=>[name,editor(name,client.act)]);
  const dialog=$('featureEditor');
  function finish() {
    if (!pi.leaveRoles()) return;
    $('roleHome').append($('roleCard'));
    dialog.close();
  }
  $('finishRole').onclick=finish;
  dialog.oncancel=e=>{e.preventDefault();finish();};
  function adjust(role) {
    dialog.append($('roleCard'));
    dialog.showModal();
    pi.editRole(role);
  }
  const switches=Object.entries(features).map(([id,item])=>{
    const btn=element('button',item.name);
    btn.type='button';
    btn.onclick=()=>{
      if (!latest || id===active || client.busy) return;
      if (content.dirty() || tools.dirty()) {
        if (!confirm('放弃尚未保存的解析或工具设置并切换功能？')) return;
        content.reset();
        tools.reset();
      }
      active=id;
      render(latest);
    };
    $('featureTabs').append(btn);
    return [id,btn];
  });
  function render(data) {
    if (!data?.toolSettings) return;
    latest=data;
    const feature=features[active],tasks=feature.tasks??[];
    tools(data);content(data,tasks);
    for (const [id,button] of switches) button.setAttribute('aria-pressed',String(id===active));
    $('featureTitle').textContent=feature.title;
    $('featureDescription').textContent=feature.description;
    $('relatedSettings').hidden=!feature.related;
    if(feature.related){
      $('relatedSettings').href='#/'+feature.related[0];
      $('relatedSettings').textContent=feature.related[1]+' →';
    }
    $('contentPanel').hidden=!tasks.length || !data.contentSettings;
    const filter=(parent,attr,list)=>{
      for (const child of $(parent).children) child.hidden=!child.getAttribute('data-'+attr)?.split(',').some(k=>list.includes(k));
    };
    filter('contentResolvers','task',tasks);
    filter('cacheFields','task',tasks);
    filter('contentServices','tasks',tasks);
    const cached=tasks.some(k=>['image','detail','audio'].includes(k));
    $('cacheBox').hidden=!cached;
    $('pluginGrid').classList.toggle('single',!cached);
    for(const id of ['originalStats','serviceAdd','pluginHint']) $(id).hidden=active!=='images';
    if (data.contentSettings?.canAddImageService===false) $('serviceAdd').hidden=true;
    $('audioNotice').hidden=active!=='speech';
    $('pluginsActive').textContent=tasks.filter(k=>data.contentSettings?.resolvers[k]).length+' / '+tasks.length+' 已开启';
    $('workerPanel').hidden=active!=='workers';
    if (active==='workers') {
      const rows=data.background??[];
      $('workerCount').textContent=rows.length+' 项委派'+(data.queues ?
        ' · '+data.queues.connections+' 个外部连接' : '');
      const queues=data.queues;
      $('workerLimits').replaceChildren(...(queues ? [['普通后台',queues.ordinary],['外部任务',queues.external],
        ['自动识图与转写',queues.media]].map(([title,counts])=>{
        const box=element('div','','taskType');
        box.append(element('b',title),element('span',counts.running+' / '+counts.limit+' 执行中'),
          element('small',counts.waiting+' 项等待'));
        return box;
      }):[]));
      if (queues?.unconfirmedCloses) {
        const warning=element('div','','taskType');
        const retry=element('button','重试关闭','outline');
        retry.type='button';
        retry.onclick=async()=>{
          retry.disabled=true;
          if (!await client.act('background-retry-close',{},'正在重试关闭连接')) retry.disabled=false;
        };
        warning.append(element('b',queues.unconfirmedCloses+' 个连接关闭未确认'),
          element('small','仍占用连接名额，重试只会关闭连接。'),retry);
        $('workerLimits').append(warning);
      }
      $('workerRows').replaceChildren(...rows.map(job=>{
        const row=element('div','','featureRole'),copy=element('div','');
        copy.append(element('b',job.name+' · '+job.group),element('small',job.stage+' · 已用 '+
          Math.max(0,Math.floor((Date.now()-job.started)/1000))+' 秒'+(job.steps?' · 第 '+job.steps+' 轮':'')));
        row.append(copy);
        if (job.cancellable) {
          const cancel=element('button','取消','outline');
          cancel.type='button';
          cancel.onclick=async()=>{
            if (!confirm('确认停止这项后台任务？')) return;
            cancel.disabled=true;
            if (!await client.act('background-cancel',{id:job.ticket},'已取消任务')) cancel.disabled=false;
          };
          row.append(cancel);
        }
        return row;
      }));
      if (!rows.length) $('workerRows').append(element('p','目前没有进行中的任务。','hint'));
    }
    const known=new Set(Object.values(features).flatMap(f=>f.tools));
    const names=data.toolSettings.names.filter(name=>name.startsWith('task.') ? active==='workers' :
      feature.tools.includes(name)||active==='chat'&&!known.has(name));
    tools.filter(names,active==='chat');
    for (const [id,item] of Object.entries(data.featureSettings??{})) {
      const ui=item.editor;
      if (ui && !forms.some(([key])=>key===id))
        forms.push([id,editor(id,client.act,[ui.title,ui.hint,ui.fields])]);
    }
    for (const [id,update] of forms) update(data.featureSettings,
      feature.settings?.includes(id) || data.featureSettings?.[id]?.editor?.section===active);
    const key=JSON.stringify([active,data.agentModels,data.piWeb]);
    if (key===modelKey) return;
    modelKey=key;
    $('featureRoles').replaceChildren(...Object.entries(feature.roles).map(([role,title])=>{
      const target=data.agentModels?.[role];
      const row=element('div','','featureRole');
      const copy=element('div','');
      copy.append(element('b',title),element('small',target?[target.bridge,target.model,target.reasoning].filter(Boolean).join(' · '):'未分配'));
      const edit=element('button','调整','outline');
      edit.disabled=!data.piWeb || !!target?.bridge && target.bridge!=='pi';
      edit.onclick=()=>adjust(role);
      row.append(copy,edit);
      return row;
    }));
  }
  return render;
}
