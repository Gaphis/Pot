import { manifests } from '../../plugin/content/manifests.js';
import { lstatSync,readFileSync } from 'node:fs';
import { z } from 'zod';

const id=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const aliases=new Map<string,string>();
if (new Set(manifests.map(item=>item.id)).size!==manifests.length)
  throw Error('Duplicate content plugin manifest.');
for (const entry of manifests) for (const name of entry.aliases??[]) {
  if (aliases.has(name) || manifests.some(item=>item.id===name)) throw Error('Duplicate content alias.');
  aliases.set(name,entry.id);
}
const pluginId=id.transform(value=>aliases.get(value)??value);
const hours=z.int().min(1).max(8760);
export const selection=z.strictObject({
  image:id.nullable(),detail:id.nullable(),document:id.nullable(),card:id.nullable(),
  audio:id.nullable().default(null),video:z.null().default(null),
});
export const senderSelection=z.strictObject({image:id.nullable(),audio:id.nullable(),document:id.nullable()});
export const cacheHours=z.strictObject({image:hours.default(168),detail:hours.default(168),audio:hours.default(24)});
const instance=z.strictObject({plugin:pluginId,options:z.record(z.string(),z.unknown()).default({})});
export const contentConfig=z.strictObject({
  providers:z.record(id,instance),
  resolvers:selection,
  senders:senderSelection.optional(),
  cacheHours:cacheHours.prefault({}),
});
const diskConfig=contentConfig.extend({providers:z.record(id,z.unknown())});
export function readContentConfig(file:string,invalid?:Set<string>) {
  const info=lstatSync(file);
  if (!info.isFile() || info.size>262144) throw Error('Invalid content settings file.');
  const raw=JSON.parse(readFileSync(file,'utf8'));
  if (!invalid) return upgradeContent(raw);
  const disk=diskConfig.parse(raw);
  for (const [key,value] of Object.entries(disk.providers)) {
    if (instance.safeParse(value).success) continue;
    invalid.add(key);
    delete disk.providers[key];
  }
  return upgradeContent(disk,invalid);
}
// Old installations used the platform's standard media output. Install
// explicit outbound references once, without borrowing any inbound choice.
export function upgradeContent(raw:unknown,invalid?:Set<string>) {
  const config=contentConfig.parse(raw);
  function ensure(id:string,plugin:string) {
    const configured=Object.entries(config.providers).find(([,v])=>v.plugin===plugin);
    if (configured) return configured[0];
    let key=id;
    for (let n=2;Object.hasOwn(config.providers,key) || invalid?.has(key);n++) key=id+n;
    config.providers[key]={plugin,options:{}};
    return key;
  }
  const senders={image:null,audio:null,document:null} as Record<keyof z.infer<typeof senderSelection>,string|null>;
  for (const item of manifests) {
    if (!item.autoInstall && (config.senders || !item.send?.length)) continue;
    const key=ensure(item.instance,item.id);
    for (const kind of item.send??[]) {
      if (senders[kind]) throw Error('Conflicting sender defaults.');
      senders[kind]=key;
    }
  }
  config.senders??=senders;
  return contentConfig.parse(config);
}

function builtInDefaults() {
  const providers:Record<string,{plugin:string}>={};
  const resolvers:z.infer<typeof selection>={image:null,detail:null,document:null,card:null,audio:null,video:null};
  for (const item of manifests) {
    if (!item.resolve?.length && !item.autoInstall && !item.send?.length) continue;
    if (Object.hasOwn(providers,item.instance)) throw Error('Duplicate default content service.');
    providers[item.instance]={plugin:item.id};
    for (const kind of item.resolve??[]) {
      if (resolvers[kind]) throw Error('Conflicting resolver defaults.');
      resolvers[kind]=item.instance;
    }
  }
  return upgradeContent({providers,resolvers});
}
export const defaults=builtInDefaults();
