import { lstatSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { configSchema,historyWindows,type Config } from '../harness/contracts.js';
import { updateConfig } from '../shared/config-store.js';
import { InputError } from '../shared/errors.js';
import { hash } from '../shared/storage.js';
import { services,localSearch } from '../harness/service-catalog.js';
import { taskLimits } from '../harness/tasks/limits.js';
import { voiceSettings,voiceProtocols } from './local-voice.js';

const port=z.int().min(1).max(65535);
const protocol=z.enum(voiceProtocols.map(item=>item.id));
const speech=z.strictObject({
  enabled:z.boolean(),provider:protocol,port,voice:z.string().regex(/^[a-zA-Z0-9_-]{0,64}$/),
  model:z.string().trim().max(128),timeoutSeconds:z.int().min(1).max(180),
});
const search=z.strictObject({enabled:z.boolean(),port});
const qqCards=configSchema.pick({qqMarkdownCards:true});
const drawing=configSchema.shape.drawing.unwrap();
const timing=configSchema.pick({directWindowMs:true,maxDirectWaitMs:true,windowMs:true,maxWaitMs:true,maxBatch:true,
  timeoutMs:true,connectionTimeoutMs:true,gateOutputRetries:true,outputRetries:true,connectionRetries:true});
const history=historyWindows.extend({ambientMinutes:configSchema.shape.ambientMinutes});
const originals=z.strictObject({maxMiB:z.int().min(32).max(4096),hours:z.int().min(1).max(168)});
type Data=Record<string,unknown>;
const revision=(o:unknown)=>hash(JSON.stringify(o));
const request=z.strictObject({key:z.string(),version:z.string().length(64),values:z.record(z.string(),z.unknown())});

function read(file:string):Data {
  const stat=lstatSync(file);
  if (!stat.isFile() || stat.size>1024*1024) throw Error();
  return JSON.parse(readFileSync(file,'utf8'));
}

// Each editor sees a separate projection. Optimistic checks cover only the
// relevant slice. Unrelated settings and private workflow details stay on disk.
export class FeatureSettings {
  private readonly editors=new Map<string,{view:Data;refresh?:()=>void;save:(version:string,values:Data)=>void}>();

  constructor(root:string,config:Config,reload:(kind:'voice'|'search')=>void) {
    const harness=join(root,'harness.json');
    const add=<T extends Data>(key:string,file:string,schema:z.ZodType<T>,project:(d:Data)=>T,
        patch:(d:Data,v:T)=>void,apply?:(v:T)=>void,live?:()=>T)=>{
      try {
        let value=project(read(file));
        const view:Data={values:value,version:revision(value),restart:!apply};
        if (key==='voice') view.protocols=voiceProtocols;
        const profiles=()=>{
          if (key!=='voice') return;
          const v=voiceSettings.parse(read(file));
          const entries=Object.fromEntries(protocol.options.map(id=>[id,v.profiles[id] ??
            (id===v.provider?{port:v.port,voice:v.voice,model:v.model}:undefined)]));
          view.profiles=entries;
        };
        profiles();
        // The gate editor shares its retry count with the timing editor.
        const refresh=live && (()=>{
          value=live();
          Object.assign(view,{values:value,version:revision(value)});
        });
        const save=(previous:string,raw:Data)=>{
          refresh?.();
          const next=schema.parse(raw);
          updateConfig(file,{previous,current:revision(value),read:d=>revision(project(d)),
            patch:d=>patch(d,next),conflict:'该项设置已变更，请刷新后重试。',
            apply:()=>{
              apply?.(next);
              profiles();
              value=next;
              Object.assign(view,{values:value,version:revision(value),pending:!apply});
            }});
        };
        this.editors.set(key,{view,refresh,save});
      } catch { this.editors.set(key,{view:{invalid:true},save:()=>{throw new InputError('请先检查本机配置。');}}); }
    };
    add('voice',join(root,'voice.local.json'),speech,d=>{
      const v=voiceSettings.parse(d);
      const provider=protocol.parse(v.provider);
      const active=v.profiles[provider] ?? v;
      return speech.parse({provider,enabled:v.enabled,port:active.port??voiceProtocols.find(p=>p.id===provider)?.defaultPort,timeoutSeconds:v.timeoutSeconds,
        voice:active.voice??'',model:active.model??''});
    },(d,v)=>{
      if (v.enabled && !v.voice) throw new InputError('启用语音合成需要指定音色。');
      const before=voiceSettings.parse(d);
      const profiles={...before.profiles};
      if (before.port && before.voice && !profiles[before.provider])
        profiles[before.provider]={port:before.port,voice:before.voice,model:before.model};
      const active={port:v.port,voice:v.voice,model:v.model||undefined};
      profiles[v.provider]=active;
      Object.assign(d,v,active,{profiles});
      voiceSettings.parse(d);
    },()=>reload('voice'));
    const local=localSearch;
    if (local) add('search',join(root,'search.local.json'),search,d=>{
      const service=z.object({port}).nullable().parse(d[local.id]);
      return {enabled:!!service,port:service?.port??port.optional().parse(d.disabledPort)??local.localSearch!.defaultPort};
    },(d,v)=>{
      d[local.id]=v.enabled?{port:v.port}:null;
      if (v.enabled) delete d.disabledPort;
      else d.disabledPort=v.port;
    },()=>reload('search'));

    add('qqCards',harness,qqCards,d=>qqCards.strip().parse(d),
      (d,v)=>Object.assign(d,v),v=>Object.assign(config,v));
    add('background',harness,taskLimits,d=>taskLimits.parse(d.background??{}),
      (d,v)=>{d.background=v;},v=>Object.assign(config.background,v));
    add('drawing',harness,drawing,d=>configSchema.shape.drawing.parse(d.drawing),
      (d,v)=>{d.drawing=v;},v=>Object.assign(config.drawing,v));
    add('timing',harness,timing,d=>timing.strip().parse(d),
      (d,v)=>Object.assign(d,v),v=>Object.assign(config,v),()=>timing.strip().parse(config));
    add('history',harness,history,d=>({
      ...configSchema.shape.historyWindowKiB.parse(d.historyWindowKiB),
      ambientMinutes:configSchema.shape.ambientMinutes.parse(d.ambientMinutes),
    }),(d,{ambientMinutes,...windows})=>{
      d.historyWindowKiB=windows;
      d.ambientMinutes=ambientMinutes;
    },({ambientMinutes,...windows})=>{
      Object.assign(config.historyWindowKiB,windows);
      config.ambientMinutes=ambientMinutes;
    });
    add('originals',harness,originals,d=>{
      const {maxMiB,hours}=configSchema.shape.imageCache.parse(d.imageCache);
      return {maxMiB,hours};
    },(d,v)=>{d.imageCache=v;});
    for (const {settings} of services) {
      if (!settings) continue;
      const {key,file,schema,project,editor}=settings;
      if (this.editors.has(key)) throw Error('Duplicate service editor.');
      add(key,join(root,file),schema,project,(d,v)=>Object.assign(d,v));
      this.editors.get(key)!.view.editor=editor;
    }
  }

  snapshot() {
    for (const editor of this.editors.values()) editor.refresh?.();
    return Object.fromEntries([...this.editors].map(([name,item])=>[name,item.view]));
  }
  save(raw:unknown) {
    const {key,version,values}=request.parse(raw);
    const editor=this.editors.get(key);
    if (!editor) throw new InputError('未知的功能设置。');
    editor.save(version,values);
  }
}
