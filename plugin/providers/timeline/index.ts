import type { ServicePlugin } from '../../../harness/service-plugin.js';

// Sample the whole interval, retaining its endpoints. Prefer distinct text
// so a run of repeated messages doesn't crowd out the rest of the recap.
export default {
  id:'timeline',
  capabilities:{group_recap:{default:true,run(rows,limit) {
    const unique=new Map<string,number>();
    rows.forEach(({text},i)=>unique.set(text.trim(),i));
    const ids=[...unique.values()].sort((a,b)=>a-b);
    if (ids.length<=limit) return ids;
    return Array.from({length:limit},(_,i)=>ids[Math.round(i*(ids.length-1)/(limit-1))]!);
  }}},
} satisfies ServicePlugin;
