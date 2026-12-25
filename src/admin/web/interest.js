import { $, element } from './dom.js';

const fields = ['proactive', 'continuation', 'direct'].map(key => ({
  id: key + 'InterestThreshold', output: key + 'Value',
}));
const equal = (a,b) => fields.every(({id}) => a[id] === b[id]);

function showScore(input, output) {
  const value = Number(input.value);
  const percent = (value - Number(input.min)) / (Number(input.max) - Number(input.min)) * 100;
  input.style.setProperty('--fill', percent + '%');
  input.setAttribute('aria-valuetext', value + ' 分，满分 10 分');
  output.replaceChildren(element('b',String(value)), element('span',' / 10'));
}

export function interestPanel(client) {
  let current, defaults, original, mentionBonus;
  let editing = false, saving = false, editable = false;
  const sample = $('sampleScore');
  const read = () => Object.fromEntries(fields.map(({id}) => [id, Number($(id).value)]));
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
    const draft = read();
    editing = !equal(draft,current);
    const conflict = editing && !equal(original,current);
    for (const {id,output} of fields) {
      $(id).disabled = saving || !editable;
      showScore($(id),$(output));
    }
    $('gateSave').disabled = saving || !editable || !editing || conflict;
    $('gateSave').textContent = saving ? '保存中…' : '保存设置';
    $('gateDefault').disabled = saving || !editable || equal(draft,defaults);
    $('gateUndo').hidden = !editing;
    $('gateUndo').disabled = saving;
    $('gateUndo').textContent = conflict ? '载入新值' : '撤销';
    $('gateNotice').hidden = editable && !conflict;
    $('gateNotice').textContent = conflict ? '其他页面已更新阈值，请载入新值后再调整。'
      : '此实例未提供本地配置，阈值只读。';
    if (!editing) original = current;
    preview();
  }
  function set(values) {
    for (const {id} of fields) $(id).value = String(values[id]);
    paint();
  }
  for (const {id} of fields) $(id).oninput = paint;
  sample.oninput = preview;
  $('gateDefault').onclick = () => set(defaults);
  $('gateUndo').onclick = () => set(current);
  $('gateForm').onsubmit = async event => {
    event.preventDefault();
    if (!editing || !editable || saving || client.busy || !equal(original,current)) return;
    const next = read();
    saving = true;
    paint();
    try {
      await client.act('interest-settings', {previous:original, next}, '门控设置已保存，下一轮生效');
    } finally {
      saving = false;
      paint();
    }
  };
  return ({interest}) => {
    if (!interest) return;
    mentionBonus = interest.mentionBonus ?? 1;
    current = interest.values;
    defaults = interest.defaults;
    editable = interest.editable;
    if (!editing) {
      original = current;
      set(current);
    } else paint();
  };
}
