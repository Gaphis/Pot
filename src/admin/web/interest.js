import { $, element } from './dom.js';

const fields = ['proactive', 'continuation', 'direct'].map(key => ({
  id: key + 'InterestThreshold', output: key + 'Value',
}));
const equal = (a,b) => fields.every(({id}) => a[id] === b[id]) &&
  JSON.stringify(a.mentionOnly)===JSON.stringify(b.mentionOnly) && a.attentionNote===b.attentionNote && a.gateOutputRetries===b.gateOutputRetries;

function showScore(input, output) {
  const value = Number(input.value);
  const percent = (value - Number(input.min)) / (Number(input.max) - Number(input.min)) * 100;
  input.style.setProperty('--fill', percent + '%');
  input.setAttribute('aria-valuetext', value + ' 分，满分 10 分');
  output.replaceChildren(element('b',String(value)), element('span',' / 10'));
}

// Counterfactual for one decision at a time. No simulated topic transitions.
export function compareGates(live, scope, byGroup, limits) {
  const delivered=new Set(live.filter(e=>e.turnId && e.delivery==='result').map(e=>e.turnId));
  const result={count:0,more:0,less:0,confirmed:0,hints:0};
  for (const {decision:d,turnId,confirmed} of live) {
    if (!d?.sample || d.score==null || (scope && d.sample.scope!==scope)) continue;
    const band=d.mode==='direct' || d.mode==='continuation' ? d.mode : 'proactive';
    const key=band+'InterestThreshold';
    if (!scope && byGroup?.[d.sample.scope]?.[key]!==undefined) continue;
    result.count++;
    if (d.sample.blocked) continue;
    const passes=d.score>=limits[key];
    if (band==='direct') {
      if (passes!==(d.score>=d.threshold)) result.hints++;
    } else if (passes && !d.reply) result.more++;
    else if (!passes && d.reply) {
      result.less++;
      if (confirmed || delivered.has(turnId)) result.confirmed++;
    }
  }
  return result;
}

export function interestPanel(client,{scopeTitle=id=>id}={}) {
  let current, defaults, original, mentionBonus;
  let editing = false, saving = false, editable = false;
  let latest,signature,scope='',live=[],shortPreview={};
  const chooser=$('gateScope'),note=$('attentionNote');
  const retries=$('gateOutputRetries');
  const only=$('mentionOnly'), start=$('mentionStart'), end=$('mentionEnd');
  const days=Array.from('一二三四五六日',name=>{
    const button=element('button','周'+name,'outline');
    button.type='button';
    button.onclick=()=>{
      button.setAttribute('aria-pressed',button.getAttribute('aria-pressed')!=='true');
      paint();
    };
    $('mentionDays').append(button);
    return button;
  });
  only.onchange=start.oninput=end.oninput=paint;
  const inherit=new Map();
  const overrides=new Set();
  const sample = $('sampleScore');
  const read = () => Object.fromEntries(fields.map(({id}) => [id, Number($(id).value)]));
  function draftValues() {
    if (!scope) return {...read(),gateOutputRetries:Number(retries.value)};
    const values=Object.fromEntries([...overrides].map(id=>[id,Number($(id).value)]));
    if (only.checked) values.mentionOnly={
      weekdays:days.flatMap((button,i)=>button.getAttribute('aria-pressed')==='true'?[i+1]:[]),
      start:start.value,end:end.value,
    };
    if (note.value.trim()) values.attentionNote=note.value.trim().replace(/[\r\n\u2028\u2029]+/gu,' ');
    return values;
  }
  function preview() {
    showScore(sample, $('sampleValue'));
    const value = Number(sample.value);
    const limits = read();
    const samples=scope?[shortPreview[scope]]:Object.values(shortPreview);
    const count=samples.reduce((sum,item)=>sum+(item?.count??0),0);
    const tokens=samples.reduce((sum,item)=>sum+(item?.tokens??0),0);
    $('shortPreview').textContent=count?'单字和单个表情 · 最近每群最多 50 轮 · '+count+' 轮门控 · 已报告 '+tokens+' tokens · 仅试算':'';
    const stats=compareGates(live,scope,latest.byGroup,limits);
    $('gateComparison').textContent=stats.count
      ? stats.count+' 轮 · 多放行 '+stats.more+' 轮 · 少放行 '+stats.less+' 轮（其中已发结果 '+stats.confirmed+' 轮） · 仅改变低兴趣提示 '+stats.hints+' 轮'
      : '当前范围还没有可比较的记录。';
    const boosted = Math.min(10,value + mentionBonus);
    const rows = [
      ['主动接话', value >= limits.proactiveInterestThreshold, '可以参与', '保持旁听'],
      ['延续对话', value >= limits.continuationInterestThreshold, '可以继续', '停止接话'],
      ['@ 或点名 · 新话题', boosted >= limits.proactiveInterestThreshold, boosted+' 分，可参与', boosted+' 分，保持旁听'],
      ['私聊或明确请求', value >= limits.directInterestThreshold, '正常交给主模型', '提示低兴趣，仍交给主模型'],
    ];
    $('sampleResults').replaceChildren(...rows.map(([title,pass,yes,no])=>{
      const row = element('div','');
      row.append(element('span',title), element('b',pass ? yes : no, pass ? 'positive' : 'muted'));
      return row;
    }));
  }
  function paint() {
    if (!current) return;
    const draft = draftValues();
    editing = !equal(draft,current);
    const conflict = editing && !equal(original,current);
    chooser.disabled=saving || editing;
    $('gateGroup').hidden=!scope;
    $('gateRetries').hidden=!!scope;
    retries.disabled=!!scope || saving || !editable;
    note.disabled=!editable || saving;
    for (const {id,output} of fields) {
      $(id).disabled = saving || !editable;
      const button=inherit.get(id);
      button.hidden=!scope;
      button.disabled=saving || !editable || !overrides.has(id);
      button.textContent=overrides.has(id) ? '恢复全局值（'+latest.values[id]+'）' : '跟随全局';
      if (scope && !overrides.has(id)) $(id).value=String(latest.values[id]);
      showScore($(id),$(output));
    }
    $('mentionWindow').disabled=!scope || !editable || saving;
    $('mentionTimes').hidden=!only.checked;
    const invalid=draft.mentionOnly && (!draft.mentionOnly.weekdays.length || !start.value || !end.value || start.value===end.value);
    $('mentionSpan').textContent=invalid?'请选择星期和不同的起止时间':end.value<start.value?'次日结束':'当天结束';
    $('gateSave').disabled = saving || !editable || !editing || conflict || !!invalid;
    $('gateSave').textContent = saving ? '保存中…' : '保存设置';
    $('gateDefault').disabled = saving || !editable || equal(draft,defaults);
    $('gateDefault').textContent=scope?'清除本群设置':'恢复默认';
    $('gateUndo').hidden = !editing;
    $('gateUndo').disabled = saving;
    $('gateUndo').textContent = conflict ? '载入新值' : '撤销';
    $('gateNotice').hidden = editable && !conflict;
    $('gateNotice').textContent = conflict ? '其他页面已更新设置，请载入新值后再调整。'
      : '此实例未提供本地配置，门控设置只读。';
    if (!editing) original = current;
    preview();
  }
  function set(values) {
    overrides.clear();
    for (const {id} of fields) {
      if (scope && values[id]!==undefined) overrides.add(id);
      $(id).value = String(values[id] ?? latest.values[id]);
    }
    only.checked=!!values.mentionOnly;
    start.value=values.mentionOnly?.start??'22:00';
    end.value=values.mentionOnly?.end??'07:00';
    days.forEach((button,i)=>button.setAttribute('aria-pressed',values.mentionOnly?.weekdays.includes(i+1)??true));
    note.value=values.attentionNote??'';
    if (!scope) retries.value=String(values.gateOutputRetries);
    paint();
  }
  function select() {
    scope=chooser.value || '';
    current=scope ? latest.byGroup?.[scope] ?? {} : latest.values;
    defaults=scope ? {} : latest.defaults;
    original=current;
    set(current);
  }
  for (const {id} of fields) {
    const button=element('button','','gateInherit outline');
    button.type='button';
    button.hidden=true;
    button.onclick=()=>{overrides.delete(id);paint();};
    $(id).parentNode.append(button);
    inherit.set(id,button);
    $(id).oninput=()=>{if (scope) overrides.add(id);paint();};
  }
  chooser.onchange=select;
  retries.onchange=paint;
  note.oninput=paint;
  sample.oninput = preview;
  $('gateDefault').onclick = () => set(defaults);
  $('gateUndo').onclick = () => set(current);
  $('gateForm').onsubmit = async event => {
    event.preventDefault();
    if ($('gateSave').disabled || !editing || !editable || saving || client.busy || !equal(original,current)) return;
    const next = draftValues();
    saving = true;
    paint();
    try {
      await client.act('interest-settings', {...(scope && {scope}),previous:original, next}, '门控设置已保存，下一轮生效');
    } finally {
      saving = false;
      paint();
    }
  };
  return ({interest,archiveGroups=[],entries,gateSamples,shortPreview:previewData}) => {
    shortPreview=previewData ?? {};
    live=gateSamples ?? entries?.live ?? [];
    if (!interest) return;
    latest=interest;
    const groups=archiveGroups.map(g=>[g.scope,g.label||scopeTitle(g.scope)]);
    const key=JSON.stringify(groups);
    if (key!==signature) {
      signature=key;
      chooser.replaceChildren(...[['','全局默认'],...groups].map(([id,label])=>{
        const option=element('option',label);
        option.value=id;
        return option;
      }));
      if (scope && !groups.some(([id])=>id===scope)) {scope='';editing=false;}
      chooser.value=scope;
    }
    mentionBonus = interest.mentionBonus ?? 1;
    current=scope ? interest.byGroup?.[scope] ?? {} : interest.values;
    defaults=scope ? {} : interest.defaults;
    editable = interest.editable;
    if (!editing) {
      original = current;
      set(current);
    } else paint();
  };
}
