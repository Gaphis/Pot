import { services } from '../plugin/providers/services.js';

// Discovery order never determines routing. Conflicting names and defaults
// must be fixed at build time, before any saved setting can select a service.
function unique<T>(items:readonly T[],name:string) {
  if (items.length>1) throw Error('Ambiguous default for '+name);
  return items[0];
}
if (new Set(services.map(item=>item.id)).size!==services.length)
  throw Error('Duplicate service plugin.');

const settings=services.flatMap(s=>s.settings?[s.settings]:[]);
const hostEditors=new Set(['voice','search','background','drawing','timing','history','originals','qqCards']);
if (settings.some(item=>hostEditors.has(item.key))) throw Error('Duplicate service editor.');
if (new Set(settings.map(item=>item.key)).size!==settings.length ||
    new Set(settings.map(item=>item.file)).size!==settings.length ||
    settings.some(item=>!/^[-a-z0-9.]+\.json$/.test(item.file))) throw Error('Invalid service settings.');
export const localSearch=unique(services.filter(s=>s.localSearch),'local search editor');
export { services };
export const defaultVoice=unique(services.filter(s=>s.voice?.default),'voice');
export const defaultDraw=unique(services.filter(s=>s.defaultFor?.includes('draw')),'draw')?.id;
export const defaultSearch=unique(services.filter(s=>s.defaultFor?.includes('search')),'search')?.id;
