import { publicPage } from '../../bridge/protocol.js';

export function pagesIn(text: string) {
  return (text.match(/https?:\/\/[^\s<>"'，。！？、；）】》]+/giu) ?? []).map((raw) =>
    raw.replace(/[.,;!?)\]]+$/u, ''),
  );
}

export function includesPage(text: string, url: string) {
  const target = publicPage.safeParse(url).data;
  return !!target && pagesIn(text).some((raw) => publicPage.safeParse(raw).data === target);
}
