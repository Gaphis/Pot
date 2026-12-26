import { $, element } from './dom.js';

const fields = ['proactive', 'continuation', 'direct'].map(key => ({
  id: key + 'InterestThreshold', output: key + 'Value',
}));
const equal = (a,b) => fields.every(({id}) => a[id] === b[id]) &&
  a.attentionNote===b.attentionNote && a.gateOutputRetries===b.gateOutputRetries;

function showScore(input, output) {
  const value = Number(input.value);
  const percent = (value - Number(input.min)) / (Number(input.max) - Number(input.min)) * 100;
  input.style.setProperty('--fill', percent + '%');
  input.setAttribute('aria-valuetext', value + ' 分，满分 10 分');
  output.replaceChildren(element('b',String(value)), element('span',' / 10'));
}

export function interestPanel(client,{scopeTitle=id=>id}={}) {
  let current, defaults, original, mentionBonus;
  let editing = false, saving = false, editable = false;
  let latest,signature,scope='';
  const chooser=$('gateScope'),note=$('attentionNote');
  const retries=$('gateOutputRetries');
  const inherit=new Map();
  const overrides=new Set();
  const sample = $('sampleScore');
  const read = () => Object.fromEntries(fields.map(({id}) => [id, Number($(id).value)]));
  function draftValues() {
    if (!scope) return {...read(),gateOutputRetries:Number(retries.value)};
    const values=Object.fromEntries([...overrides].map(id=>[id,Number($(id).value)]));
    if (note.value.trim()) values.attentionNote=note.value.trim().replace(/[\r\n\u2028\u2029]+/gu,' ');
    return values;
  }
  function preview() {
    showScore(sample, $('sampleValue'));
    const value = Number(sample.value);
    const limits = read();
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
    $('gateSave').disabled = saving || !editable || !editing || conflict;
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
    if (!editing || !editable || saving || client.busy || !equal(original,current)) return;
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
  return ({interest,archiveGroups=[]}) => {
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
