import type { ContextInput } from '../agents.js';
import type { SelectedTurn } from '../ports.js';

type Decision = SelectedTurn['decision'];
type Sources = SelectedTurn['sources'];
export type TurnSnapshot = Readonly<Pick<SelectedTurn,'context'|'decision'|'recentRefs'|'sources'>>;

// Preserve Message identity for withdrawal, cached image enrichment and GateHistory's
// WeakMaps. Freeze selection and routing, never the host's mutable message objects.
function fixed<T>(items:T[]) {
  const copy=items.slice();
  Object.freeze(copy);
  return copy;
}

export function snapshotTurn(context:ContextInput,decision:Decision,recentRefs:string[]|undefined,sources:Sources):TurnSnapshot {
  const selected = Object.freeze({
    ...context,
    triggers:fixed(context.triggers),
    recent:context.recent && fixed(context.recent),
    archivedQuotes:context.archivedQuotes && fixed(context.archivedQuotes),
  });
  return Object.freeze({
    context:selected,
    decision:Object.freeze({...decision}),
    recentRefs:recentRefs && fixed(recentRefs),
    sources:fixed(sources.map(source=>Object.freeze({...source,assets:fixed(source.assets)}))),
  });
}
