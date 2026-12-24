export const $ = (id) => document.getElementById(id);

export function decorate() {
  const icons = {
    meter: 'M4 4v16h16M9 15v-3m5 3V6m5 9V9',
    pot: 'M2 10h20M4 11q0 10 5 10h6q5 0 5-10M5 7h14M10 4h4M2 14h2m16 0h2',
    log: 'M8 6h12M8 12h12M8 18h12M3 6h.5M3 12h.5M3 18h.5',
    help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4 3c-1 .5-1 1.5-1 2M12 17h.01',
    activity: 'M2 12h4l4-9 4 18 3-9h5',
    eye: 'M2 12Q12-3 22 12Q12 27 2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    inbox: 'M3 13l3-9h12l3 9v6H3zM3 13h5l2 3h4l2-3h5',
    chat: 'M4 16a7 7 0 0 1-1.5-4.6C2.5 6.8 6.6 3 12 3s9.5 3.8 9.5 8.4S17.4 20 12 20c-1.5 0-2.8-.3-4-.8L3 21zM8 11.5h.1m3.9 0h.1m3.9 0h.1',
    send: 'M21 3L3 10l8 3 3 8zM11 13 21 3',
    tune: 'M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2Q4 12 12 22Q20 12 12 2',
    right: 'M9 6l6 6-6 6',
    down: 'M5 9l7 7 7-7',
    close: 'M6 6l12 12M6 18 18 6',
    link: 'M10 14l4-4m-6 1-3 3a4 4 0 0 0 6 6l3-3m2-4 3-3a4 4 0 0 0-6-6l-3 3',
    copy: 'M8 8h13v13H8zM15 5V3H3v12h2',
    key: 'M11 14a5 5 0 1 1-2-2L18 3h3v4h-3v3h-3zM7 17h.1',
    user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 6 0 0 1 16 0',
    users: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21a7 6 0 0 1 14 0M16 4a4 4 0 0 1 0 8m2 4q4 1 4 5',
    save: 'M4 3h13l4 4v14H3V3zM8 3v6h8V3M7 21v-7h10v7',
    plug: 'M8 3v5m8-5v5M4 8h16M6 8v4a6 6 0 0 0 12 0V8M12 18v4',
    trash: 'M3 6h18M9 6V3h6v3M5 6l1.5 15h11L19 6M10 10v7m4-7v7',
    shield: 'M12 2l8 4v6q0 6-8 10-8-4-8-10V6zM8.5 12l2.5 2.5 5-5',
  };
  for (const node of document.querySelectorAll('[data-i]')) {
    node.innerHTML =
      '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="' +
      icons[node.dataset.i] +
      '"/></svg>';
  }
  for (let i = 0; i < 43; i++) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute(
      'd',
      'M-80 ' +
        (122 + i * 2) +
        ' C240 ' +
        (248 - i * 2) +
        ' 336 ' +
        (208 - i * 6) +
        ' 470 ' +
        (86 - i * 2.4) +
        ' S660 ' +
        (30 + i * 6.2) +
        ' 805 ' +
        (157 + i * 2) +
        ' S1080 ' +
        (128 - i * 4) +
        ' 1220 ' +
        (20 - i * 4),
    );
    path.setAttribute('stroke', '#6de6ba');
    path.setAttribute('opacity', 0.08 + i * 0.003);
    path.setAttribute('stroke-width', '.85');
    path.setAttribute('fill', 'none');
    $('waves').append(path);
  }
}
let timer;
export const stamp = (time) => new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
export function element(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}
export function notice(text) {
  clearTimeout(timer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  timer = setTimeout(() => {
    $('toast').hidden = true;
  }, 3500);
}
export function control(text, handler, className = '') {
  const b = element('button', text, className);
  b.type = 'button';
  b.onclick = handler;
  return b;
}
export const prettyDate = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '尚未发布');
export const number = new Intl.NumberFormat('zh-CN');

export function createLabels() {
  let dialogues = [];
  let scopeNames = new Map();
  function peerTitle(d) {
    const suffix = ' …' + d.id.slice(-7);
    if (!d.name) return (d.kind === 'group' ? '群聊' : '私聊') + suffix;
    const duplicate = dialogues.some((row) => row.key !== d.key && row.name === d.name);
    return d.name + (duplicate ? suffix : '');
  }
  const scopeTitle = (scope) => scopeNames.get(scope) ?? scope;
  const labelText = (text) => text.replace(/\b[a-f0-9]{12}\b/g, scopeTitle);

  return {
    peerTitle,
    scopeTitle,
    labelText,
    get entries() {
      return scopeNames.entries();
    },
    refresh(rows) {
      dialogues = rows;
      scopeNames = new Map(rows.map((d) => [d.scope, peerTitle(d)]));
    },
  };
}
