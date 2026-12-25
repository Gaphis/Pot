import { $, element } from './dom.js';

const titles = {
  schedule_create:'创建定时任务',schedule_list:'查询定时任务',schedule_update:'修改定时任务',
  schedule_cancel:'取消定时任务',schedule_result:'查询执行结果',reply_voice:'语音回复',
  parse_share_card:'分享卡片解析',
  history_exact:'群记录 · 时间和成员',history_fuzzy:'群记录 · 模糊检索',
  draw:'绘图',web_research:'联网检索',inspect_image:'原图补查',recall_memory:'查阅记忆',confirm_lookup:'低兴趣查询确认',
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
  const keyFor=data=>JSON.stringify([data.toolSettings.version,data.toolSettings.choices,data.dialogues.map(d=>[d.key,d.name])]);
  let switches=[],providers=[];
  function show() {
    const {toolSettings:s,dialogues}=latest;
    const selected=scope.value;
    scope.replaceChildren(option('','所有会话'),...dialogues.map(room=>
      option(room.key,room.name || scopeTitle(room.scope))));
    scope.value=Object.hasOwn(s.groups,selected) ? selected : '';
    const rule=s.groups[scope.value];
    version=s.version;
    signature=keyFor(latest);
    dirty=false;
    save.disabled=true;
    switches=s.names.map(name=>{
      const label=element('label','');
      const input=element('input','');
      input.type='checkbox';
      input.value=name;
      const locked=!!rule && (s.disabled.includes(name) || (rule.allow && !rule.allow.includes(name)));
      input.disabled=!!locked;
      input.checked=!locked && !(rule ? rule.deny ?? [] : s.disabled).includes(name);
      label.append(input,element('span',s.titles?.[name] ?? titles[name] ?? name));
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
      label.append(select);
      return {label,select,name};
    });
    $('outboundSettings').hidden=!!rule;
    $('outboundReview').checked=!!s.outboundReview;
    $('toolProviders').replaceChildren(...providers.map(c=>c.label));
    $('toolNote').textContent=rule ? '灰色项由全局或白名单限制。' :
      '切换供应方对新请求生效。ComfyUI 仍需绘图授权。语音和 SearXNG 使用本机配置的端口。';
  }
  scope.onchange=show;
  $('toolReset').onclick=show;
  form.onchange=e=>{
    if (e.target===scope) return;
    dirty=true;
    save.disabled=false;
  };
  form.onsubmit=async e=>{
    e.preventDefault();
    if (!dirty || saving) return;
    const rule=latest.toolSettings.groups[scope.value];
    const disabled=switches.filter(c=>c.input.disabled ? rule?.deny?.includes(c.name) : !c.input.checked).map(c=>c.name);
    const body=scope.value ? {group:scope.value} :
      {providers:Object.fromEntries(providers.map(p=>[p.name,p.select.value]))};
    if (!rule && $('outboundReview').checked!==!!latest.toolSettings.outboundReview)
      body.outboundReview=$('outboundReview').checked;
    saving=true;
    save.disabled=true;
    try {
      if (await act('tool-settings',{version,disabled,...body},'工具设置已保存')) show();
      else save.disabled=false;
    } finally { saving=false; }
  };
  return data=>{
    latest=data;
    const s=data.toolSettings;
    $('toolPanel').hidden=!s?.editable;
    if (!s?.editable) return;
    if (saving) return;
    const key=keyFor(data);
    if (signature===key) return;
    if (dirty && (!scope.value || Object.hasOwn(s.groups,scope.value))) {
      if (s.version!==version) {
        $('toolNote').textContent='工具设置已在其他页面更改，请重新载入。';
        save.disabled=true;
      }
      return;
    }
    show();
  };
}
