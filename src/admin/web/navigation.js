import { $, notice } from './dom.js';

export function setupNavigation(client, activate, mayLeave = () => true) {
  const links = Array.from($('routes').querySelectorAll('a'));
  const views = Array.from(document.querySelectorAll('[data-pages]'));
  const items = new Map(links.map(a => [a.getAttribute('href').slice(2), a]));

  function menu(open) {
    document.body.classList.toggle('menu-open', open);
    $('showMenu').setAttribute('aria-expanded', String(open));
    $('scrim').hidden = !open;
    $('content').inert = open;
    if (open) $('hideMenu').focus();
  }
  $('showMenu').onclick = () => menu(true);
  $('hideMenu').onclick = $('scrim').onclick = () => {
    menu(false);
    $('showMenu').focus();
  };
  document.addEventListener('keydown', event => {
    if (!$('scrim').hidden && event.key === 'Escape') $('hideMenu').click();
  });
  for (const link of links) link.onclick = () => menu(false);

  function route(initial = false) {
    if (!initial && location.hash === '#content') return;
    const requested = location.hash === '#qq' ? 'connection' : location.hash.slice(2);
    const page = items.has(requested) ? requested : 'overview';
    const previous = document.body.dataset.page;
    if (previous && previous !== page && !mayLeave(previous)) {
      history.replaceState(null,'','#/'+previous);
      return;
    }
    const link = items.get(page);
    $('pageTitle').textContent = link.textContent.trim();
    document.title = $('pageTitle').textContent + ' · Pot';
    document.body.dataset.page = page;
    $('gateTitle').textContent = page === 'interest' ? '参与阈值' : '兴趣门控';
    for (const view of views) view.hidden = !view.dataset.pages.split(' ').includes(page);
    for (const node of links) {
      if (node === link) node.setAttribute('aria-current', 'page');
      else node.removeAttribute('aria-current');
    }
    activate(page);
    if (!initial) {
      menu(false);
      $('content').focus({preventScroll:true});
      window.scrollTo(0, 0);
      if (page === 'messages') $('messages').scrollTop = $('messages').scrollHeight;
    }
  }

  document.querySelector('.skip').onclick = event => {
    event.preventDefault();
    $('content').focus();
  };
  window.addEventListener('hashchange', () => route());
  window.addEventListener('resize', () => {
    if (window.innerWidth > 990 && !$('scrim').hidden) menu(false);
  });
  $('refreshState').onclick = async () => {
    const button = $('refreshState');
    button.disabled = true;
    try {
      if (await client.poll()) notice('状态已刷新');
    } finally {
      button.disabled = false;
    }
  };
  route(true);
}
