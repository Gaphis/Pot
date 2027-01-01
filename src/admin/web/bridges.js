import { $, element } from './dom.js';
import { roles } from './dashboard.js';

export function bridgePanel({act}) {
  const form=$('bridgeSettings');
  const save=$('bridgeSave'), reset=$('bridgeReset'), status=$('bridgeFeedback');
  let state, draft, revision, dirty=false, busy=false;
  const instanceActions=[];
  const label=id=>state.plugins.find(p=>p.id===id)?.label ?? id;
  function update() {
    if (!state) return;
    const stale=revision!==state.revision;
    for (const node of form.querySelectorAll('input,select,.bridgeInstance button')) node.disabled=busy || node.dataset.locked==='true';
    save.disabled=busy || !dirty || stale;
    reset.disabled=busy || !dirty;
    for (const button of instanceActions) button.disabled=dirty || busy;
    status.textContent=stale ? '模型桥状态已变化，请还原后重新编辑。'
      : busy ? '正在连接模型桥…'
      : dirty ? '切换后，受影响角色的在途响应可能被丢弃。'
      : '默认使用第一项。角色可单独分配，未指定的子角色跟随上级。';
  }
  function edit() { dirty=true; update(); }
  function select(title,value,options,change) {
    const field=element('label',''), control=element('select','');
    for (const [id,name] of options) {
      const option=element('option',name);
      option.value=id;
      option.selected=value===id;
      control.append(option);
    }
    control.onchange=()=>{change(control.value);edit();};
    field.append(element('span',title),control);
    return field;
  }
  async function submit(body) {
    if (busy || !state || revision!==state.revision) return;
    busy=true;
    update();
    try {
      if (await act('bridge-settings',{revision,...body},'模型桥已更新') && state) restore();
    } finally { busy=false;update(); }
  }
  function draw() {
    instanceActions.length=0;
    const list=$('bridgeList'), assignments=$('bridgeRoles');
    list.replaceChildren();
    for (const plugin of state.plugins) {
      const key=plugin.id, enabled=draft.enabled.includes(key);
      const missing=plugin.installed===false || plugin.failure==='MISSING_PLUGIN';
      if (missing && !enabled) continue;
      const box=element('div','','bridgeInstance');
      const top=element('div','','cardTitle');
      const toggle=element('button',enabled?'停用':'启用','outline');
      toggle.type='button';
      toggle.dataset.locked=String(enabled && draft.enabled.length===1);
      toggle.onclick=()=>{
        if (enabled) {
          draft.enabled=draft.enabled.filter(id=>id!==key);
          for (const role of state.roles) if (draft.roles[role]===key) delete draft.roles[role];
        } else draft.enabled.push(key);
        edit();draw();
      };
      const failure={MISSING_PLUGIN:'插件未安装，请停用或重新安装',TIMEOUT:'连接超时',
        BRIDGE_EXIT:'子进程退出',INVALID_SELECTION:'模型握手失败',INVALID_OPTIONS:'设置无效，请修复或清除后重启此桥'}[plugin.failure];
      const stateLabel=failure ? failure+(plugin.recovering?' · 正在重试':'') :
        plugin.recovering?'正在恢复':plugin.ready?'就绪':'未就绪';
      top.append(element('strong',plugin.label),element('span',!enabled?'已停用':stateLabel,
        enabled && plugin.ready?'positive':'muted'));
      if (enabled && !missing) {
        const restart=element('button','重启此桥','outline end');
        restart.type='button';
        restart.onclick=()=>confirm('只重启 '+plugin.label+'？该桥上的在途请求可能中断。') && submit({restart:key});
        instanceActions.push(restart);
        top.append(restart);
      }
      if (state.plugins.length>1) top.append(toggle);
      box.append(top);
      if (enabled) for (const field of plugin.fields??[]) {
        const row=element('label',''), input=element('input','');
        input.maxLength=512;
        input.value=draft.options[key]?.[field.key]??'';
        input.placeholder=field.placeholder??'';
        input.oninput=()=>{(draft.options[key]??={})[field.key]=input.value;edit();};
        row.append(element('span',field.label),input);
        box.append(row);
      }
      list.append(box);
    }
    for (const key of state.retainedOptions??[]) {
      const box=element('div','','bridgeInstance');
      const row=element('div','','cardTitle');
      const remove=element('button','清除遗留设置','outline end');
      remove.type='button';
      remove.onclick=()=>confirm('清除模型桥 '+key+' 的遗留设置？清除后无法恢复。') &&
        submit({removeOptions:key});
      instanceActions.push(remove);
      const plugin=state.plugins.find(p=>p.id===key);
      const reason=plugin?.failure==='INVALID_OPTIONS' ? '设置无效，原值保留在本机' :
        plugin && plugin.failure!=='MISSING_PLUGIN' ? '旧版字段已保留' : '已卸载 · 设置已保留';
      row.append(element('strong',key),element('span',reason,'muted'),remove);
      box.append(row);
      list.append(box);
    }
    assignments.replaceChildren();
    const options=draft.enabled.map(id=>[id,label(id)]);
    if (options.length>1) {
      assignments.append(select('默认模型桥',draft.enabled[0],options,id=>{
        draft.enabled=[id,...draft.enabled.filter(other=>other!==id)];
        draw();
      }));
      for (const role of state.roles) {
        const parent=state.inheritFrom[role];
        const hint=parent?'跟随'+roles[parent]:'跟随默认';
        assignments.append(select(roles[role]??role,draft.roles[role]??'',[['',hint],...options],id=>{
          if (id) draft.roles[role]=id;
          else delete draft.roles[role];
        }));
      }
    }
    $('bridgeActions').hidden=state.plugins.length===1 && !state.plugins[0]?.fields?.length && !dirty;
    update();
  }
  function restore() {
    draft=structuredClone(state.settings);
    revision=state.revision;
    dirty=false;
    draw();
  }
  reset.onclick=restore;
  form.onsubmit=event=>{
    event.preventDefault();
    if (!save.disabled) return submit({settings:draft});
  };
  return data=>{
    form.hidden=!data.bridges;
    if (form.hidden) {state=undefined;dirty=false;return;}
    const changed=!state || state.revision!==data.bridges.revision;
    const health=state?.healthRevision!==data.bridges.healthRevision;
    state=data.bridges;
    if (changed && !dirty) restore();
    else if (health && !changed) draw();
    else update();
  };
}
