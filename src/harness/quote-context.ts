import { boundedText } from './gate-summary.js';
import { abbreviated } from './message-links.js';

// Archive keys relate rows to their timeline IDs, including after a restart.
// Symbols survive object spread but never enter the serialized prompt.
export const quoteSource = Symbol('quoteSource');
export interface QuoteExcerpt {
  [quoteSource]: string;
  text: string;
  self: boolean;
  sameSender: boolean;
  clipped: boolean;
  media: string[];
}
export interface ArchivedQuote extends QuoteExcerpt {
  // Nearest first. Only the direct quote can supply image capabilities.
  parents?: QuoteExcerpt[];
  images: (string | undefined)[];
}
export type TurnQuote = Omit<ArchivedQuote,'images'> & {triggerId:string};
type Node = QuoteExcerpt | {ref:string};
// This flag is local projection metadata, never part of the model input.
const requiredRef=Symbol('opaque direct quote');
type Chain = Node & {triggerId:string;parents?:Node[];parentsClipped?:true;[requiredRef]?:true};

const bytes = (value:unknown) => Buffer.byteLength(JSON.stringify(value));

// Only substitute IDs actually visible in this request. An ancestor in the
// live ring may be absent after windowing, compaction or a detached turn.
export function missingQuotes(quotes:TurnQuote[], visible:ReadonlyMap<string,string>, unresolved?:ReadonlySet<string>) {
  const project = (node:QuoteExcerpt):Node => {
    const key=node[quoteSource];
    const ref=visible.get(key) ?? (key && visible.get(abbreviated(key)));
    return ref ? {ref} : node;
  };
  return quotes.flatMap(({triggerId,parents,...direct}):Chain[]=>{
    const root=project(direct);
    const rest=parents?.map(project);
    // An opaque platform quote has no replyToId in the trigger itself.
    const required='ref' in root && unresolved?.has(triggerId);
    if ('ref' in root && !required && !rest?.some(row=>'text' in row)) return [];
    return [{triggerId,...root,parents:rest,...(required && {[requiredRef]:true as const})}];
  });
}

function fitChain(chain:Chain, limit:number) {
  if (bytes(chain)<=limit) return chain;
  const {parents,...root}=chain;
  const item:Chain={...root,...(parents?.length && {parentsClipped:true})};
  if (bytes(item)>limit && 'text' in item) {
    const raw=item.text;
    item.text='';
    item.clipped=true;
    item.media=item.media.slice();
    while (item.media.length && bytes(item)+Math.min(32,bytes(raw)-2)>limit) item.media.pop();
    item.text=boundedText(raw,limit-bytes(item));
    if (!item.text && !item.media.length) return;
  }
  if (bytes(item)>limit) {
    // The link itself is more important than the truncation marker.
    return root[requiredRef] && bytes(root)<=limit ? root : undefined;
  }
  for (const parent of parents??[]) {
    const next=[...(item.parents??[]),parent];
    if (bytes({...item,parents:next})>limit) break;
    item.parents=next;
  }
  if ('ref' in item && !item[requiredRef] && !item.parents?.some(row=>'text' in row)) return;
  return item;
}

// Reserve the shortest necessary opaque links first. Their IDs have
// different lengths, so an equal per-chain quota can lose a link even when
// all of them fit. Emit in trigger order, regardless of allocation order.
export function fitQuotes(chains:Chain[], budget:number) {
  const kept=new Map<Chain,Chain>();
  let remaining=budget-Buffer.byteLength(',"archivedQuotes":[]')+1;
  const required=chains.flatMap(chain=>chain[requiredRef] && 'ref' in chain
    ? [{chain,item:{triggerId:chain.triggerId,ref:chain.ref}}] : []);
  for (const {chain,item} of required.sort((a,b)=>bytes(a.item)-bytes(b.item))) {
    const size=bytes(item)+1;
    if (size>remaining) break;
    kept.set(chain,item);
    remaining-=size;
  }
  // Give short chains' unused space back to earlier, larger excerpts.
  for (const fair of [true,false]) {
    for (const [i,chain] of chains.entries()) {
      const old=kept.get(chain);
      if (old===chain || !remaining) continue;
      const allowance=fair ? Math.floor(remaining/(chains.length-i)) : remaining;
      const size=old ? bytes(old)+1 : 0;
      const item=fitChain(chain,allowance+size-1);
      if (!item || bytes(item)+1<=size) continue;
      kept.set(chain,item);
      remaining-=bytes(item)+1-size;
    }
  }
  return kept.size ? chains.flatMap(chain=>kept.get(chain)??[]) : undefined;
}
