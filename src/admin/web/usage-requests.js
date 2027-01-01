import { $,element,number,control,notice } from './dom.js';
import { adminFetch } from './access.js';

export function usageRequests({scopeTitle,roles,failureText,diagnosticTime}) {
  const requests=$('usageRequests');
  const previous=$('usageRequestPrevious'),next=$('usageRequestNext'),latest=$('usageRequestLatest');
  const form=$('usageFilters'),clear=$('usageClearGroup');
  const anonymous=$('usageExportAnonymous'),identified=$('usageExportIdentified');
  let state,filter,summary,pages=[],cursor,loading=false;
  const kinds={direct:'直接触发',batch:'群聊批次',command:'命令',memory:'记忆',scheduled:'定时',system:'系统'};

  function showRequests(rows) {
    const table=element('table','');
    const header=table.createTHead().insertRow();
    for (const label of ['时间 / 轮次','会话窗口 / 触发用户','类型 / 模型','结果 / 耗时','输入','缓存读 / 写','输出','总量'])
      header.append(element('th',label));
    const body=table.createTBody();
    const tasks={accepted:'绘图接单',finished:'成图配文',full:'队满说明'};
    const windows={group:'群聊',private:'私聊',unknown:'会话'};
    const phases={gate:'门控',initial:'首轮',followUp:'跟进',scheduled:'定时',schedule:'定时管理',feedback:'工具反馈'};
    for (const row of rows) {
      const tr=body.insertRow();
      const time=tr.insertCell();
      time.textContent=diagnosticTime.format(row.time);
      if (row.turnId) time.append(element('small','#'+row.turnId.slice(0,8)));
      const source=tr.insertCell(),origin=row.origin;
      source.textContent=origin ? windows[origin.window]+' · '+scopeTitle(origin.scope) : '系统调用';
      if (origin?.users.length) {
        const users=origin.users.map(id=>memberLabel(origin.scope,id));
        source.append(element('small',users.join('、')));
      }
      if (row.sessionTag) source.append(element('small','模型会话 '+row.sessionTag));
      const type=tr.insertCell();
      type.textContent=[kinds[origin?.trigger],roles[row.role],tasks[row.task]??phases[row.phase]].filter(Boolean).join(' · ');
      type.append(element('small',[row.bridge,row.provider,row.model].filter(Boolean).join(' / ')));
      const result=tr.insertCell();
      result.textContent=failureText(row)||'成功';
      result.append(element('small',row.durationMs+' ms'));
      const {input,output,cacheRead,cacheWrite,totalTokens,reasoningTokens}=row.usage;
      const cache=(cacheRead??0)+(cacheWrite??0);
      tr.insertCell().textContent=number.format(input+cache);
      tr.insertCell().textContent=cacheWrite>0 || (cacheRead!==undefined && row.usage.cacheReported!==false) ?
        number.format(cacheRead??0)+' / '+number.format(cacheWrite??0) : '—';
      const out=tr.insertCell();
      out.textContent=number.format(output);
      if (reasoningTokens!==undefined) out.append(element('small','推理 '+number.format(reasoningTokens)));
      tr.insertCell().textContent=number.format(totalTokens??input+cache+output);
    }
    $('usageRequestRows').replaceChildren(rows.length?table:element('p','暂无请求用量记录。','note'));
  }

  function memberLabel(scope,id) {
    const member=state?.members?.rows?.find(m=>m.id===id && m.scope===scope);
    return [member?.card||member?.username,id].filter(Boolean).join(' ');
  }

  function groupLabel(group) {
    if (group.key==='system') return '系统或未记录';
    if (filter.by==='user') return scopeTitle(group.scope)+' · '+memberLabel(group.scope,group.label);
    if (filter.by==='scope') return scopeTitle(group.label);
    if (filter.by==='trigger') return kinds[group.label];
    if (filter.by==='role') return roles[group.label];
    return group.label;
  }

  function showSummary(report) {
    summary=report.summary;
    const text=[number.format(summary.calls)+' 次请求',number.format(summary.totalTokens)+' Token',
      '失败 '+summary.failed+' · 空响应 '+summary.empty+' · 重试 '+summary.retries];
    if (report.groupCount>report.groups.length) text.push('显示用量最高的 50 / '+report.groupCount+' 组');
    if (report.warning) text.push(report.warning);
    $('usageSummary').textContent=text.join(' · ');
    $('usageOverlap').hidden=filter.by!=='user';
    clear.hidden=filter.key===undefined;
    const table=element('table','');
    const head=table.createTHead().insertRow();
    for (const label of ['分组','请求','失败','重试','输入','缓存读','输出','总量','命中率','平均耗时'])
      head.append(element('th',label));
    const body=table.createTBody();
    for (const group of report.groups) {
      const row=body.insertRow();
      const title=groupLabel(group);
      const cell=row.insertCell();
      if (filter.key!==undefined) cell.textContent=title;
      else cell.append(control(title,()=>load({...filter,key:group.key},[])));
      const hit=group.cachedInput?(100*group.cacheRead/group.cachedInput).toFixed(1)+'%':'—';
      for (const value of [group.calls,group.failed,group.retries,group.input,group.cacheRead,group.output,group.totalTokens])
        row.insertCell().textContent=number.format(value);
      row.insertCell().textContent=hit;
      row.insertCell().textContent=number.format(Math.round(group.durationMs/group.calls))+' ms';
    }
    $('usageGroups').replaceChildren(...(report.groups.length?[table]:[]));
  }

  function busy(value) {
    loading=value;
    $('usageApply').disabled=latest.disabled=clear.disabled=value;
    next.disabled=value || !cursor;
    previous.disabled=value || !pages.length;
    anonymous.disabled=identified.disabled=value || !summary?.calls || summary.calls>20000;
  }

  async function send(action,body) {
    const response=await adminFetch('/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
    if (!response.ok) throw Error((await response.json()).error||'请求失败');
    return response;
  }

  async function load(query,targets) {
    if (loading) return;
    busy(true);
    try {
      const response=await send('usage-stats',{...query,before:targets.at(-1)});
      const page=await response.json();
      filter={...query,through:page.through};
      cursor=page.next;
      pages=targets;
      if (page.summary) showSummary(page);
      showRequests(page.items);
      $('usageRequestRows').scrollTop=0;
    } catch (error) {
      notice(error.message||'明细读取失败');
    } finally {
      busy(false);
    }
  }

  function search() {
    const from=$('usageFrom').value||undefined,to=$('usageTo').value||undefined;
    if (from && to && from>to) return notice('起始日期不能晚于结束日期。');
    return load({from,to,by:$('usageBy').value||'scope',result:$('usageResult').value||'all'},[]);
  }

  async function download(mode) {
    if (loading || !filter) return;
    busy(true);
    try {
      const response=await send('usage-export',{...filter,mode});
      const url=URL.createObjectURL(await response.blob());
      const link=document.createElement('a');
      link.href=url;
      link.download='pot-usage-'+mode+'.md';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    } catch (error) {
      notice(error.message||'导出失败');
    } finally {
      busy(false);
    }
  }

  form.onsubmit=event=>{event.preventDefault();return search();};
  requests.ontoggle=()=>{if (requests.open && !filter) void search();};
  clear.onclick=()=>load({...filter,key:undefined},[]);
  latest.onclick=()=>filter ? load({...filter,through:undefined},[]) : search();
  previous.onclick=()=>load(filter,pages.slice(0,-1));
  next.onclick=()=>load(filter,[...pages,cursor]);
  anonymous.onclick=()=>download('anonymous');
  identified.onclick=()=>download('identified');
  return data=>{
    state=data;
    if (document.body.dataset.page==='usage' && requests.open && !filter && !loading) void search();
  };
}
