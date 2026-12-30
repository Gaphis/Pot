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

// Budget the complete field (including the comma) after required data.
// Share space between direct quotations before shortening distant parents.
export function fitQuotes(chains:Chain[], budget:number) {
  let remaining=budget-Buffer.byteLength(',"archivedQuotes":[]');
  const kept:Chain[]=[];
  for (const [i,chain] of chains.entries()) {
    const slots=chains.length-i;
    const item=fitChain(chain,Math.floor((remaining-slots+1)/slots));
    if (!item) continue;
    kept.push(item);
    remaining-=bytes(item)+1;
  }
  return kept.length ? kept : undefined;
}
