import { $, element } from './dom.js';

const titles = {
  schedule_create:'创建定时任务',schedule_list:'查询定时任务',schedule_update:'修改定时任务',
  schedule_cancel:'取消定时任务',schedule_result:'查询执行结果',reply_voice:'语音回复',
  parse_share_card:'分享卡片解析',
  history_exact:'群记录 · 时间和成员',history_fuzzy:'群记录 · 模糊检索',topic_summary:'群议题小结与来源核对',
  draw:'绘图',web_research:'联网检索',inspect_image:'原图补查',recall_memory:'查阅记忆',
};
const defaults = {reply_voice:'本机语音配置',draw:'Pi 绘图',web_research:'Pi 搜索'};
function option(value,title) {
  const node=element('option',title);
  node.value=value;
  return node;
}

export function toolPanel({act},{scopeTitle}) {
  const form=$('toolForm'),scope=$('toolScope'),save=$('toolSave');
  let latest,version,signature,dirty=false,saving=false;
  const keyFor=data=>JSON.stringify([data.serviceFailures,data.toolSettings.version,data.toolSettings.choices,data.toolSettings.reuse,data.toolSettings.taskTypes,data.toolSettings.models,data.dialogues.map(d=>[d.key,d.name])]);
  let switches=[],providers=[],reuse=[],taskOptions=[],visible,chat=true;
  const hints={
    group_activity:'OneBot 群内查询和参与管理台创建的投票、接龙',
    page_watch:'由管理台创建，按周期检查公开网页，仅变化时提醒',
    verify_public:'仅按请求提取公开关键词，查证文档、截图或卡片',
    group_recap:'按北京时间回顾群内多个话题',
    forward_read:'读取当前 OneBot 转发中的文字',
    delegate_task:'按类型委派，回执确认后才连接服务',inspect_image:'按需检查本轮图片中的细节',reply_voice:'将回复合成为 QQ 语音',reply_mention:'在当前群中提及发言人',
    reply_sticker:'收集并发送适合当前语境的表情',draw:'生成图片或编辑引用图',web_research:'搜索网页并整理来源',
    parse_share_card:'提取 B 站、X 分享链接的信息',document_read:'读取本人上传的附件',
    document_create:'生成文本、表格及 Markdown 文件',document_send:'重发本会话中本人生成的文件',
    history_exact:'按时间和发言人查找',history_fuzzy:'按话题和关键词检索',recall_memory:'主回复按需查阅当前成员的记忆',
    topic_summary:'按话题整理决定和分歧，来源限原群发起人核对。依赖模糊检索。',
    profile_read:'刷新指定成员的近期画像',profile_lookup:'查找本人的回复偏好',
    schedule_create:'创建一次性或周期任务',schedule_list:'列出本会话的个人任务',
    schedule_update:'修改时间、频率或任务内容',schedule_cancel:'取消本人的待执行任务',schedule_result:'查看最近一次执行结果',
  };
  function filter(names=visible,review=chat) {
    visible=names;chat=review;
    const selected=switches.filter(c=>!names||names.includes(c.name));
    for (const c of switches) {
      c.label.hidden=!selected.includes(c);
      c.label.classList.toggle('toolOff',!c.input.checked);
    }
    for (const c of providers) c.label.hidden=!!names&&!names.includes(c.name);
    $('toolProviders').hidden=providers.every(c=>c.label.hidden);
    for (const c of reuse) c.label.hidden=!!names&&!names.includes(c.name);
    for (const option of taskOptions) option.input.disabled=!option.connection.checked;
    $('agentReuse').hidden=!!scope.value || reuse.every(c=>c.label.hidden);
    $('taskCatalog').hidden=!names?.includes('delegate_task');
    $('toolCount').textContent=selected.filter(c=>c.input.checked).length+' / '+selected.length+' 已允许';
    $('outboundSettings').hidden=!chat || !!scope.value;
  }
  const ruleFor=(s,key)=>key?.startsWith('model:')?s.models?.[key.slice(6)]?.rule:s.groups[key];
  function show() {
    const {toolSettings:s,dialogues}=latest;
    const selected=scope.value;
    scope.replaceChildren(option('','全局默认'),...Object.entries(s.models??{}).map(([key,m])=>
      option('model:'+key,(m.current?'当前模型 · ':'模型 · ')+m.name)),
      ...dialogues.map(room=>option(room.key,'会话 · '+(room.name || scopeTitle(room.scope)))));
    scope.value=ruleFor(s,selected) ? selected : '';
    lastScope=scope.value;
    const rule=ruleFor(s,scope.value);
    version=s.version;
    signature=keyFor(latest);
    dirty=false;
    save.disabled=true;
    const types=s.taskTypes??[];
    taskOptions=[];
    $('taskCatalog').replaceChildren(element('h3','已配置的外部任务类型'),
      ...types.map(t=>{
        const row=element('div','','taskType');
        row.append(element('b',s.titles[t.name]+' · '+t.provider),element('span',t.description),
          element('small',t.steps+' 步 · 最长 '+t.timeoutSeconds+' 秒 · 空闲 '+t.idleMinutes+' 分钟释放'));
        return row;
      }),element('p',types.length?'服务连接在任务开始时建立，当前列表不代表已在线。':
        '暂无已启用的类型。在本机 config/task-agents.local.json 中配置服务与授权工具，重启机器人后生效。','hint'));
    reuse=rule ? [] : Object.entries(s.reuse??{}).map(([name,enabled])=>{
      const label=element('label',''),input=element('input','');
      input.type='checkbox';
      input.checked=enabled;
      input.value=name;
      const type=types.find(t=>t.name===name);
      label.append(input,element('span',(s.titles?.[name]??titles[name]??name)+(type?' · 保持连接':'')));
      if (!type) return {name,label,input};
      const box=element('div','','taskReuseOptions');
      box.append(label);
      for (const [key,title] of [['catalog','缓存工具目录'],['session','复用模型会话'],['summary','带入上次摘要']]) {
        const toggle=element('input','');
        toggle.type='checkbox';
        toggle.value=key;
        const initial=type.reuse?.[key]??true;
        toggle.checked=initial;
        const row=element('label','');
        row.append(toggle,element('span',title));
        box.append(row);
        taskOptions.push({name,key,input:toggle,connection:input,initial});
      }
      return {name,label:box,input};
    });
    $('agentReuseFields').replaceChildren(...reuse.map(r=>r.label));
    switches=s.names.map(name=>{
      const label=element('label','');
      const input=element('input','');
      input.type='checkbox';
      input.value=name;
      const locked=!!rule && (s.disabled.includes(name) || (rule.allow && !rule.allow.includes(name)));
      input.disabled=!!locked;
      input.checked=!locked && !(rule ? rule.deny ?? [] : s.disabled).includes(name);
      const copy=element('span','');
      copy.append(element('b',s.titles?.[name] ?? titles[name] ?? name),
        element('small',locked?'受全局或白名单限制':hints[name]??name));
      label.append(input,copy);
      return {label,input,name};
    });
    $('toolChoices').replaceChildren(...switches.map(c=>c.label));
    providers=rule ? [] : Object.entries(s.choices).map(([name,ids])=>{
      const label=element('label',(s.titles?.[name] ?? titles[name] ?? name)+' ');
      const select=element('select','');
      select.append(option('',defaults[name] ?? '默认供应方'),...ids.map(id=>option(id,id)));
      if (s.providers[name] && !ids.includes(s.providers[name]))
        select.append(option(s.providers[name],s.providers[name]+'（未配置）'));
      select.value=s.providers[name];
      select.disabled=!ids.length && !s.providers[name];
      label.append(select,element('small',ids.length?'切换后对新请求生效':'暂无已配置的执行服务'));
      return {label,select,name};
    });
    $('outboundSettings').hidden=!!rule;
    $('outboundReview').checked=!!s.outboundReview;
    $('toolProviders').replaceChildren(...providers.map(c=>c.label));
    const failures=(latest.serviceFailures??[]).map(({id,stage,reason})=>
      id+' · '+(stage==='draw'?'绘图':'搜索')+(reason==='CONFLICT'?'服务配置冲突':'初始化失败'));
    $('toolNote').textContent=failures.length ? failures.join('；') :
      rule ? '灰色项由全局或白名单限制。' : '仅在已授权的会话提供工具。';
    filter();
  }
  let lastScope='';
  scope.onchange=()=>{
    if (dirty && !confirm('切换范围会放弃尚未保存的工具设置。')) {scope.value=lastScope;return;}
    lastScope=scope.value;show();
  };
  $('toolReset').onclick=show;
  form.onchange=e=>{
    if (e.target===scope) return;
    dirty=true;
    filter();
    save.disabled=version!==latest.toolSettings.version;
  };
  form.onsubmit=async e=>{
    e.preventDefault();
    if (!dirty || saving) return;
    const rule=ruleFor(latest.toolSettings,scope.value);
    const disabled=switches.filter(c=>c.input.disabled ? rule?.deny?.includes(c.name) : !c.input.checked).map(c=>c.name);
    const body=scope.value.startsWith('model:') ? {model:scope.value.slice(6)} : scope.value ? {group:scope.value} :
      {providers:Object.fromEntries(providers.map(p=>[p.name,p.select.value]))};
    const changed=reuse.filter(r=>r.input.checked!==latest.toolSettings.reuse?.[r.name]);
    if (changed.length) body.reuse=Object.fromEntries(changed.map(r=>[r.name,r.input.checked]));
    const edits=new Set(taskOptions.filter(c=>c.input.checked!==c.initial).map(c=>c.name));
    if (edits.size) body.taskReuse=Object.fromEntries([...edits].map(name=>[name,
      Object.fromEntries(taskOptions.filter(c=>c.name===name).map(c=>[c.key,c.input.checked]))]));
    if (!rule && $('outboundReview').checked!==!!latest.toolSettings.outboundReview)
      body.outboundReview=$('outboundReview').checked;
    saving=true;
    save.disabled=true;
    try {
      if (await act('tool-settings',{version,disabled,...body},'工具设置已保存')) show();
      else save.disabled=false;
    } finally { saving=false; }
  };
  function render(data){
    latest=data;
    const s=data.toolSettings;
    $('toolPanel').hidden=!s?.editable;
    if (!s?.editable) return;
    if (saving) return;
    const key=keyFor(data);
    if (signature===key) return;
    if (dirty && (!scope.value || ruleFor(s,scope.value))) {
      if (s.version!==version) {
        $('toolNote').textContent='工具设置已在其他页面更改，请重新载入。';
        save.disabled=true;
      }
      return;
    }
    show();
  }
  render.filter=filter;
  render.dirty=()=>dirty;
  render.reset=show;
  return render;
}
