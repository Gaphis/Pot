import { publicPage } from '../../shared/web-contract.js';
import { pagesIn } from '../../shared/urls.js';
export { includesPage, pagesIn } from '../../shared/urls.js';

export function researchMode(messages:readonly {text:string;clipped?:boolean}[],available?:(direct?:boolean)=>boolean) {
  if (!available || available(false)) return {researchEnabled:true,directResearchOnly:false};
  const direct=available(true) && messages.some(m=>!m.clipped &&
    pagesIn(m.text).some(raw=>publicPage.safeParse(raw).success));
  return {researchEnabled:direct,directResearchOnly:direct};
}
