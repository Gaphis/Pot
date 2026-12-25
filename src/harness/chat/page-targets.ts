import { publicPage } from '../../bridge/protocol.js';

export function pagesIn(text: string) {
  return (text.match(/https?:\/\/[^\s<>"'，。！？、；）】》]+/giu) ?? []).map((raw) =>
    raw.replace(/[.,;!?)\]]+$/u, ''),
  );
}

export function researchMode(messages:readonly {text:string;clipped?:boolean}[],available?:(direct?:boolean)=>boolean) {
  if (!available || available(false)) return {researchEnabled:true,directResearchOnly:false};
  const direct=available(true) && messages.some(m=>!m.clipped &&
    pagesIn(m.text).some(raw=>publicPage.safeParse(raw).success));
  return {researchEnabled:direct,directResearchOnly:direct};
}

export function includesPage(text: string, url: string) {
  const target = publicPage.safeParse(url).data;
  return !!target && pagesIn(text).some((raw) => publicPage.safeParse(raw).data === target);
}
