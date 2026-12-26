'use strict';
const $=id=>document.getElementById(id);
let ticket,parentOrigin,current,catalog,provider,models=[],filter='all',request=0;
let running=false,stepId='',lastNotice='',timer;
const post=async(path,data={})=>{
  const response=await fetch('/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-Pi-Session':ticket},
    body:JSON.stringify(data),signal:AbortSignal.timeout(20000)});
  const result=await response.json();
  if(!response.ok)throw new Error(result.error||'Pi 登录窗口已过期，请关闭后重新打开。');
  return result;
};
function element(tag,text,className){
  const el=document.createElement(tag);
  if(className)el.className=className;
  if(text!==undefined)el.textContent=text;
  return el;
}
function note(text,error=false){
  $('message').className=error?'error':'';
  $('message').textContent=text;
}
function error(e){
  note(e.message==='Failed to fetch'?'Pi 登录服务已关闭，请重新打开。':e.message,true);
}
function list(){
  const q=$('filter').value.toLowerCase().trim();
  const candidates=catalog.providers.filter(p=>(filter==='all'||p[filter])&&
    (p.id+' '+p.name).toLowerCase().includes(q));
  $('count').textContent=candidates.length+' / '+catalog.providers.length;
  $('providers').replaceChildren(...candidates.map(p=>{
    const b=element('button',p.name);
    b.dataset.id=p.id;
    b.setAttribute('aria-current',String(p.id===provider?.id));
    const labels=[p.oauth?'OAuth':'',p.apiKey?'API Key':''].filter(Boolean);
    if(!labels.length)labels.push('外部配置');
    if(p.configured)labels.push('已配置');
    b.append(element('small',labels.join(' · ')));
    b.disabled=running;
    b.onclick=()=>show(p).catch(error);
    return b;
  }));
  if(!candidates.length)$('providers').append(element('p','没有匹配的提供商。'));
}
$('filter').oninput=list;
for(const b of $('filters').children)b.onclick=()=>{
  filter=b.dataset.filter;
  for(const item of $('filters').children)item.setAttribute('aria-pressed',String(item===b));
  list();
};
async function load(preferred,sync=false){
  catalog=await post(sync?'sync':'catalog');
  const rows=catalog.providers;
  const rank=p=>p.id===catalog.provider?0:p.configured?1:p.id==='openai-codex'?2:p.id==='deepseek'?3:4;
  rows.sort((a,b)=>rank(a)-rank(b)||a.name.localeCompare(b.name));
  const p=rows.find(x=>x.id===(preferred||catalog.provider))??rows.find(x=>x.configured)??
    rows.find(x=>x.id==='openai-codex')??rows[0];
  if(!p)throw new Error('Pi 没有可用的提供商。');
  await show(p);
  $('providers').querySelector('[aria-current=true]')?.scrollIntoView({block:'nearest'});
}
async function show(p,refresh=false){
  if(running)return;
  const n=++request;
  provider=p;
  list();
  $('detail').hidden=false;
  $('name').textContent=p.name;
  $('provider').textContent=p.id;
  $('badge').textContent=p.configured?'已配置':p.stored?'凭据待检查':'未配置';
  $('badge').classList.toggle('on',p.configured);
  $('oauth').hidden=!p.oauth;
  $('apiKey').hidden=!p.apiKey;
  $('logout').hidden=!p.stored;
  $('oauth').textContent=p.configured?'重新登录账号':'使用账号登录';
  $('info').textContent=p.oauth||p.apiKey?
    (p.configured?'Pi 已配置此提供商，可以直接选模型。重新登录将更新凭据。':
      p.id==='openai'?'此入口用于 OpenAI API。若使用 Codex 账号，请选择左侧的 OpenAI Codex。':
      p.id==='openai-codex'?'对应 pi auth login openai-codex。已在终端登录时，请点「刷新登录状态」。':
      '选择登录方式。凭据由 Pi 保存，Pot 不接收密钥或令牌。'):
    '此提供商使用外部配置，Pi 未提供交互式登录。';
  $('model').replaceChildren();
  $('modelLevel').replaceChildren();
  $('modelLevel').disabled=true;
  $('model').disabled=$('apply').disabled=$('refresh').disabled=true;
  $('ability').textContent='正在获取可用模型…';
  note('');
  document.querySelector('main').scrollTop=0;
  const data=await post(refresh?'refresh':'models',{provider:p.id});
  if(n!==request)return;
  models=data.models;
  $('refresh').disabled=false;
  $('model').replaceChildren(...models.map(m=>{
    const option=element('option',m.id+(m.images?' · 图文':''));
    option.value=m.id;
    option.selected=catalog.provider===p.id&&catalog.model===m.id;
    return option;
  }));
  if(!models.length)$('model').append(element('option',p.configured?'暂无可用对话模型':'请先完成登录'));
  $('apply').disabled=$('model').disabled=!models.length;
  updateModelLevel();
  $('ability').textContent=models.length?'可用对话模型 '+models.length+' 个。选择会更新 Pi 的默认模型。':
    p.configured?'该提供商可能需要刷新目录，或只支持其他类型的任务。':'完成登录后可以选择对话模型。';
}
function fillLevels(select,model,chosen,inherited){
  if(!model){
    select.replaceChildren(option('','不可用'));
    select.disabled=true;
    return;
  }
  select.disabled=false;
  select.replaceChildren(option('','跟随 · '+inherited),
    ...model.levels.map(level=>option(level,level==='off'?'off · 关闭':level)));
  select.value=model.levels.includes(chosen)?chosen:'';
}
function updateModelLevel(){
  const m=models.find(x=>x.id===$('model').value);
  fillLevels($('modelLevel'),m,m?.savedLevel,m?.defaultLevel);
}
$('model').onchange=updateModelLevel;
function setRunning(active){
  running=active;
  $('agentsTab').disabled=active;
  $('sync').disabled=active;
  document.body.classList.toggle('signing',active);
  $('login').hidden=!active;
  $('choose').hidden=$('actions').hidden=$('info').hidden=active;
  stepId=lastNotice='';
  $('challenge').replaceChildren();
  $('notice').replaceChildren();
  $('progress').textContent='';
  list();
}
function addLink(url,label){
  if(!url||!URL.canParse(url)||new URL(url).protocol!=='https:')return;
  const link=element('a',label);
  link.href=url;
  link.target='_blank';
  link.rel='noopener noreferrer';
  $('notice').append(link);
}
function renderNotice(value){
  const signature=JSON.stringify(value);
  if(lastNotice===signature)return;
  lastNotice=signature;
  $('notice').replaceChildren();
  if(!value)return;
  if(value.code){
    $('notice').append(element('p','在提供商网站输入下方设备码。请勿分享设备码。'),element('strong',value.code));
  }
  const useWindows=catalog.windowsBrowser && value.link && value.linkId;
  if(value.link)$('notice').append(element('p','授权网站 · '+new URL(value.link).host));
  if(useWindows){
    const open=element('button','用 Windows 默认浏览器打开');
    open.id='openWindows';
    open.className='primary';
    open.onclick=async()=>{
      open.disabled=true;
      try{
        await post('open-browser',{id:value.linkId});
        note('已请求 Windows 打开授权页。请保留此窗口，等待登录完成。');
      }catch(e){error(e);}
      finally{open.disabled=false;}
    };
    $('notice').append(open);
  }
  if(value.link){
    const copy=element('button','复制授权链接');
    copy.id='copyLink';
    if(!useWindows)copy.className='primary';
    copy.onclick=async()=>{
      try{
        await navigator.clipboard.writeText(value.link);
        note('已复制。请直接粘贴到浏览器地址栏，不要分享链接。');
      }catch{
        if(!copy.isConnected)return;
        // Keep the temporary URL inside the Pi frame even if the browser
        // denies clipboard access. A read-only field cannot trigger navigation.
        let field=$('manualLink');
        if(!field){
          field=element('input');
          field.id='manualLink';
          field.readOnly=true;
          field.autocomplete='off';
          field.setAttribute('aria-label','本次授权链接');
          field.value=value.link;
          copy.after(field);
        }
        field.focus();
        field.select();
        note('浏览器未允许自动复制。请手动复制已选中的链接，粘贴到浏览器地址栏。',true);
      }
    };
    $('notice').append(copy,element('p',useWindows?
      '保留此窗口，在默认浏览器完成授权，或复制链接到其他浏览器的地址栏。请勿分享授权链接。':
      '保留此窗口，将链接粘贴到浏览器地址栏完成授权。请勿分享授权链接。'));
  }
  if(value.instructions)$('notice').append(element('p',value.instructions));
  if(value.info)$('notice').append(element('p',value.info));
  for(const link of value.links??[])if(link.url!==value.link)addLink(link.url,link.label||'打开说明');
}
function renderStep(step){
  if((step?.id??'')===stepId)return;
  stepId=step?.id??'';
  const box=$('challenge');
  box.replaceChildren();
  if(!step)return;
  const label=element('label',step.type==='manual_code'?
    (provider.id==='openai'?'授权成功后自动返回。若回调失败，请粘贴完整的本机回调地址。':
      '授权成功后自动返回。若回调失败，可在此粘贴最终跳转地址或授权码。'):step.message);
  box.append(label);
  if(step.type==='select'){
    for(const option of step.options){
      const label=option.id==='browser'?'浏览器登录':option.id==='device_code'?'设备码登录':option.label;
      const b=element('button',label);
      if(option.id==='device_code')b.append(element('small','适合 WSL 或浏览器无法回调的环境'));
      if(option.description)b.append(element('small',option.description));
      b.onclick=()=>reply(step.id,option.id);
      box.append(b);
    }
  }else{
    const field=element('input');
    field.id='input';
    label.htmlFor=field.id;
    field.type=step.type==='text'?'text':'password';
    field.autocomplete='off';
    field.spellcheck=false;
    field.placeholder=step.placeholder||'';
    field.maxLength=12288;
    const b=element('button',step.type==='manual_code'?'提交授权码':'继续');
    b.className='primary';
    b.onclick=()=>{const value=field.value;field.value='';void reply(step.id,value);};
    field.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)b.click();};
    box.append(field,b);
    if(step.type!=='manual_code')field.focus();
  }
}
async function reply(id,value){
  if(stepId!==id)return;
  clearTimeout(timer);
  for(const el of $('challenge').querySelectorAll('button,input'))el.disabled=true;
  note('');
  try{await post('answer',{id,value});}catch(e){stepId='';error(e);}
  await poll();
}
function loginError(state){
  const {stage,code}=state.failure??{stage:'start',code:'PI_LOGIN'};
  const step={start:'初始化',select:'选择方式',prompt:'填写信息',browser:'浏览器授权',device:'设备码授权',exchange:'令牌交换',save:'保存凭据'}[stage];
  const hints={
    CALLBACK_BUSY:'本机回调端口 1455 正被占用，请先结束其他登录，或使用设备码。',
    EADDRINUSE:'本机回调端口已占用，请结束其他登录后重试。',
    BAD_CALLBACK:'请重新发起授权并使用本次登录的完整回调地址。',
    STATE_MISMATCH:'此回调不属于当前登录，请关闭旧授权页面后重试。',
    DEVICE_DISABLED:'账号未启用设备码登录，请改用浏览器登录。',
    CREDENTIAL_SYNC:'凭据已保存，但模型列表同步失败，请刷新登录状态。',
    ERR_MODULE_NOT_FOUND:'Pi 组件加载失败，请关闭并重新打开 Pi 登录窗口。',
    EACCES:'请检查当前用户对 Pi 配置目录的访问权限。',
    EPERM:'请检查当前用户对 Pi 配置目录的访问权限。',
    HTTP_429:'请求过于频繁，请稍后重试。',
  };
  const hint=hints[code]??(code==='PI_LOGIN'?'请重新打开 Pi 窗口后重试，或使用终端登录。':
    code.startsWith('HTTP_')?'提供商拒绝了请求，请检查授权页面上的提示。':'请检查 Pi 所在系统的网络、代理和证书。');
  return state.provider+' · '+step+'失败（'+code+'）。'+hint;
}
async function poll(){
  clearTimeout(timer);
  if(!running)return;
  const n=++request;
  try{
    const state=await post('status');
    if(n!==request||!running)return;
    if(state.phase!=='pending'){
      setRunning(false);
      await load(provider.id);
      if(state.phase==='success')note('Pi 已保存凭据。请选择模型并应用配置。');
      else if(state.phase==='failed')note(loginError(state),true);
      else note('登录已取消或超时。');
      return;
    }
    renderNotice(state.notice);
    renderStep(state.prompt);
    $('progress').textContent=state.progress||(state.prompt?'':'等待提供商授权…');
    timer=setTimeout(poll,850);
  }catch(e){setRunning(false);error(e);}
}
async function login(method){
  if(running)return;
  if(provider.stored&&!confirm('重新登录将替换 Pi 为该提供商保存的凭据。继续吗？'))return;
  ++request;
  setRunning(true);
  note('');
  try{await post('login',{provider:provider.id,method});await poll();}
  catch(e){setRunning(false);error(e);}
}
$('oauth').onclick=()=>login('oauth');
$('apiKey').onclick=()=>login('api_key');
$('sync').onclick=async()=>{
  $('sync').disabled=true;
  try{await load(provider?.id,true);note('已重新读取 Pi 登录状态。');}
  catch(e){error(e);}
  finally{$('sync').disabled=running;}
};
$('cancel').onclick=async()=>{
  ++request;clearTimeout(timer);
  try{await post('cancel');await poll();}catch(e){setRunning(false);error(e);}
};
$('refresh').onclick=()=>show(provider,true).catch(e=>{$('refresh').disabled=false;error(e);});
function apply(){window.parent.postMessage('pi-apply',parentOrigin);}
$('apply').onclick=async()=>{
  const id=provider.id,model=$('model').value;
  const thinkingLevel=$('modelLevel').value||null;
  if(!confirm('将 Pi 默认模型改为 '+id+' / '+model+'，推理级别为 '+(thinkingLevel??'跟随 Pi 默认')+'，并重启 Pot？正在执行的任务会取消。'))return;
  $('apply').disabled=true;
  try{await post('select',{provider:id,model,thinkingLevel});apply();}
  catch(e){$('apply').disabled=false;error(e);}
};
$('reload').onclick=()=>{if(confirm('重新读取 Pi 配置并重启 Pot？正在执行的任务会取消。'))apply();};
$('logout').onclick=async()=>{
  const id=provider.id;
  const active=current.ready&&(current.provider===id||Object.values(current.agents??{}).some(m=>m.provider===id));
  if(!confirm('移除 Pi 保存的 '+id+' 凭据？其他使用同一 Pi 目录的会话也会受影响，环境变量不变。'+(active?'Pot 将重启并取消当前任务。':'')))return;
  try{
    await post('logout',{provider:id});
    if(active)return apply();
    await load(id);
    note('已移除 Pi 保存的登录凭据。');
  }catch(e){error(e);}
};
window.addEventListener('message',async e=>{
  if(ticket || e.source!==window.parent || e.data?.type!=='pi-open' ||
    !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(e.origin))return;
  ticket=e.data.ticket;
  parentOrigin=e.origin;
  current=e.data.current;
  if(e.data.view==='agents'){
    document.body.classList.add('inlineAgents');
    document.querySelector('nav').hidden=true;
    $('agentApply').textContent='保存并重启机器人';
    window.parent.postMessage('pi-ready',parentOrigin);
    await openAssignments(e.data.role);
    return;
  }
  $('activeModel').textContent=current.ready?'Pot 正在使用 '+current.provider+' / '+current.model:'Pot 尚未启用模型';
  window.parent.postMessage('pi-ready',parentOrigin);
  try{await load();}catch(e){error(e);}
});

const agentNames={
  main:'主回复',interest:'门控与兴趣',draw:'普通绘图 · GPT Image',memory:'成员画像与记忆',rag:'RAG · 群消息检索与排序',
  vision:'图像识别',detail:'原图补查',compact:'门控上下文压缩',mainCompact:'主回复上下文压缩',web:'WebFetch · 联网检索',mention:'@ 关联信息抽取',personality:'人格更新',outbound:'出站消息检查',
};
let assignmentData,draft,dirty=false;
function switchTab(agents){
  $('accountsTab').setAttribute('aria-pressed',String(!agents));
  $('agentsTab').setAttribute('aria-pressed',String(agents));
  $('agents').hidden=!agents;
  document.querySelector('aside').hidden=agents;
  document.querySelector('main').hidden=agents;
}
function agentNote(message,error=false){
  $('agentNote').classList.toggle('error',error);
  $('agentNote').textContent=message;
}
function option(id,label){
  const node=element('option',label);
  node.value=id;
  return node;
}
function effective(role){
  const parent=assignmentData.inheritFrom[role];
  const own=draft[role];
  if(own?.provider)return own;
  const base=parent?effective(parent):assignmentData.defaultModel;
  return own?{...base,thinkingLevel:own.thinkingLevel}:base;
}
function setAgentLevel(role,level){
  if(level)draft[role]={...draft[role],thinkingLevel:level};
  else if(draft[role]?.provider)delete draft[role].thinkingLevel;
  else delete draft[role];
}
function isVisual(role){return role==='vision'||role==='detail'||role==='draw';}
function choices(role,group){
  if(role==='draw')return group.models.filter(m=>m.draw);
  return group.models.filter(m=>!isVisual(role)||m.images);
}
function filterAgents() {
  const query = $('agentFilter').value.trim().toLowerCase();
  let visible = 0;
  for (const row of $('agentRows').children) {
    const role = row.dataset.role;
    const { provider, model } = effective(role);
    const text = [role, agentNames[role], provider, model].join(' ').toLowerCase();
    row.hidden = !text.includes(query);
    if (!row.hidden) visible++;
  }
  $('noAgent').hidden = !!visible;
}
$('agentFilter').oninput = filterAgents;

function renderAssignments(){
  const {roles,providers,inheritFrom,defaultModel}=assignmentData;
  $('defaultLabel').textContent='Pi 默认模型 · '+defaultModel.provider+' / '+(defaultModel.model||'未选择');
  const rows=roles.map(role=>{
    const row=element('div');
    row.className='agentRow';
    row.dataset.role=role;
    const label=element('label',agentNames[role]);
    label.htmlFor='provider-'+role;
    const status=element('small','');
    label.append(status);
    const source=element('select');
    source.id=label.htmlFor;
    source.setAttribute('aria-label',agentNames[role]+'提供商');
    const parent=inheritFrom[role];
    const follow='跟随'+(parent?agentNames[parent]:' Pi 默认');
    source.append(option('',follow));
    const groups=providers.filter(g=>choices(role,g).length);
    for(const g of groups)source.append(option(g.id,g.name));
    const model=element('select');
    model.id='model-'+role;
    model.setAttribute('aria-label',agentNames[role]+'模型');
    const level=element('select');
    level.id='thinking-'+role;
    level.setAttribute('aria-label',agentNames[role]+'推理级别');
    level.onchange=()=>{
      setAgentLevel(role,level.value);
      dirty=true;
      updateAssignments();
    };
    const bound=draft[role]?.provider?draft[role]:undefined;
    if(bound&&!groups.some(g=>g.id===bound.provider))source.append(option(bound.provider,bound.provider+'（不可用）'));
    source.value=bound?.provider??'';
    if(bound){
      const group=groups.find(g=>g.id===bound.provider);
      const possible=group?choices(role,group):[];
      for(const m of possible)model.append(option(m.id,m.id));
      if(!possible.some(m=>m.id===bound.model))model.append(option(bound.model,bound.model+'（不可用）'));
      model.value=bound.model;
    }
    source.onchange=()=>{
      const group=groups.find(g=>g.id===source.value);
      if(group){
        const available=choices(role,group);
        const previous=effective(role);
        const selected=previous.provider===group.id&&available.some(m=>m.id===previous.model)?previous.model:available[0].id;
        draft[role]={provider:group.id,model:selected,thinkingLevel:draft[role]?.thinkingLevel};
      }else delete draft[role];
      dirty=true;
      renderAssignments();
      $('provider-'+role).focus({preventScroll:true});
    };
    model.onchange=()=>{
      if(!model.value)return;
      dirty=true;
      if(bound){
        draft[role].model=model.value;
        updateAssignments();
      }else{
        // A model chosen directly from the inherited provider becomes an
        // explicit binding, without changing its parent or sibling roles.
        draft[role]={...draft[role],provider:effective(role).provider,model:model.value};
        renderAssignments();
        $('model-'+role).focus({preventScroll:true});
      }
    };
    const levelLabel=element('label','推理级别','mobileLevel');
    levelLabel.htmlFor=level.id;
    row.append(label,source,model,levelLabel,level,element('small','','resolvedAgent'));
    return row;
  });
  const scroll=$('agentRows').scrollTop;
  $('agentRows').replaceChildren(...rows);
  $('agentRows').scrollTop=scroll;
  updateAssignments();
}
function updateAssignments(){
  let invalid=0,inactive=0;
  const reset=[];
  filterAgents();
  for(const row of $('agentRows').children){
    const role=row.dataset.role;
    const m=effective(role);
    const group=assignmentData.providers.find(p=>p.id===m.provider);
    const target=group?.models.find(t=>t.id===m.model);
    const missing=!target || (isVisual(role)&&!target.images) || (role==='draw' && !target.draw);
    if(missing){if(draft[role])invalid++;else inactive++;}
    const model=$('model-'+role);
    const bound=!!draft[role]?.provider;
    if(!bound){
      const available=group?choices(role,group):[];
      model.replaceChildren(option('',m.provider+' / '+(m.model||'未选择')),
        ...available.map(item=>option(item.id,item.id)));
      model.disabled=!available.length;
    }
    const parent=assignmentData.inheritFrom[role];
    const parentLevel=!bound&&parent?effective(parent).thinkingLevel:undefined;
    const fallback=parentLevel??target?.savedLevel??target?.defaultLevel;
    const ownLevel=draft[role]?.thinkingLevel;
    if(target && ownLevel && !target.levels.includes(ownLevel)){
      setAgentLevel(role,'');
      dirty=true;
      reset.push(agentNames[role]);
    }
    fillLevels($('thinking-'+role),missing?null:target,draft[role]?.thinkingLevel,fallback);
    if(missing && ownLevel){
      const level=$('thinking-'+role);
      level.replaceChildren(option('','恢复跟随'),option(ownLevel,ownLevel+'（不可用）'));
      level.value=ownLevel;
      level.disabled=false;
    }
    row.classList.toggle('invalid',missing);
    row.querySelector('small').textContent=missing?(role==='draw'?'需要 OpenAI Codex 登录':target?'模型不支持图片':'未登录或模型不可用'):
      bound?'独立选择':draft[role]?.thinkingLevel?'独立推理级别':'自动跟随';
    if (role==='web' && !missing) {
      row.querySelector('small').textContent+=' · '+(target.search?'搜索与网页总结':'仅指定网页总结');
    }
    model.title=m.provider+' / '+m.model;
    row.lastElementChild.textContent=model.title;
  }
  const inline=document.body.classList.contains('inlineAgents');
  if(inline && dirty)window.parent.postMessage('pi-dirty',parentOrigin);
  $('agentApply').disabled=!!invalid || (inline && !dirty);
  $('agentReset').disabled=!Object.keys(draft).length;
  if(invalid)agentNote('有 '+invalid+' 项独立选择不可用，请重新选择或恢复跟随。',true);
  else if(reset.length)agentNote(reset.join('、')+' 的原档位不可用，已恢复跟随。',true);
  else if(!assignmentData.providers.length)agentNote(inline?'请退出编辑，在「登录与默认模型」中登录提供商。':'请先在「登录与默认模型」中登录提供商。');
  else if(inactive)agentNote(inactive+' 项跟随的模型不可用，对应任务会暂停。',true);
  else agentNote(dirty?'尚未保存更改。':'独立选择 '+Object.keys(draft).length+' / '+assignmentData.roles.length+' 项');
}
$('accountsTab').onclick=()=>{
  if(dirty&&!confirm('放弃尚未保存的 Agent 模型选择？'))return;
  dirty=false;
  switchTab(false);
};
$('agentsTab').onclick=()=>openAssignments();
async function openAssignments(role){
  if(running||!$('agents').hidden)return;
  switchTab(true);
  $('agentFilter').value='';
  $('noAgent').hidden=true;
  $('agentRows').replaceChildren();
  $('agentApply').disabled=$('agentReset').disabled=true;
  agentNote('正在读取 Pi 可用模型…');
  try{
    assignmentData=await post('agents');
    draft=structuredClone(assignmentData.agents);
    dirty=false;
    renderAssignments();
    if(assignmentData.roles.includes(role)){
      const model=$('model-'+role);
      const control=model.disabled?$('provider-'+role):model;
      control.scrollIntoView({block:'center'});
      control.focus({preventScroll:true});
    }
  }catch(e){agentNote(e.message,true);}
}
$('agentReset').onclick=()=>{draft={};dirty=true;renderAssignments();};
$('agentApply').onclick=async()=>{
  if(!confirm('保存各角色的模型设置并重启机器人？任务数据会发送给所选提供商。重启时会短暂断开连接，未完成的任务可能被取消。'))return;
  $('agentApply').disabled=true;
  $('agents').inert=true;
  try{await post('agents/save',{agents:draft});dirty=false;apply();}
  catch(e){$('agents').inert=false;$('agentApply').disabled=false;agentNote(e.message,true);}
};
