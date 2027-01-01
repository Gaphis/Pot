import { isDeepStrictEqual } from 'node:util';
import { catalog } from '../../plugin/content/catalog.js';
import { contentConfig,defaults,readContentConfig } from './config.js';
import type { Capabilities,ContentPlugin,Resolvers,Senders,ContentModels } from './plugin.js';

const kinds=['image','detail','document','card','audio'] as const;
type Kind=typeof kinds[number];

function resolve(raw:unknown,models:ContentModels|undefined,plugins:readonly ContentPlugin[],
    current?:{config:ReturnType<typeof contentConfig.parse>;providers:Map<string,Capabilities>},
    invalid?:Set<string>,created:Capabilities[]=[]) {
  const config=contentConfig.parse(raw);
  const types=new Map(plugins.map(plugin=>[plugin.id,plugin]));
  if (types.size!==plugins.length) throw Error('Duplicate content plugin.');
  const providers=new Map<string,Capabilities>();
  for (const [id,{plugin,options}] of Object.entries(config.providers)) {
    const factory=types.get(plugin);
    const prior=current?.providers.get(id);
    if (prior && isDeepStrictEqual(current?.config.providers[id],config.providers[id])) {
      providers.set(id,prior);
      continue;
    }
    try {
      if (!factory) throw Error('Unknown content plugin.');
      const provider=factory.create(options,{models});
      providers.set(id,provider);
      created.push(provider);
    } catch (error) {
      if (!invalid) throw error;
      invalid.add(id);
      delete config.providers[id];
    }
  }
  const choices={} as Record<Kind,string[]>;
  for (const kind of kinds) {
    choices[kind]=[...providers.keys()].filter(id=>!!providers.get(id)?.[kind]);
    const selected=config.resolvers[kind];
    if (selected!==null && !choices[kind].includes(selected)) {
      if (!invalid) throw Error('Unsupported content operation.');
      invalid.add(selected);
      config.resolvers[kind]=null;
    }
  }
  const senderChoices={} as Record<keyof Senders,string[]>;
  for (const kind of ['image','audio','document'] as const) {
    senderChoices[kind]=[...providers.keys()].filter(id=>!!providers.get(id)?.send?.[kind]);
    const id=config.senders?.[kind];
    if (id && !senderChoices[kind].includes(id)) {
      if (!invalid) throw Error('Unsupported outgoing operation.');
      invalid.add(id);
      config.senders![kind]=null;
    }
  }
  return {config,providers,choices,senderChoices};
}

export class ContentRegistry {
  private readonly listeners=new Set<()=>void>();
  private readonly closing=new Set<Promise<void>>();
  private readonly staged=new Map<()=>void,Set<Capabilities>>();
  private closed=false;
  private active:ReturnType<typeof resolve>;
  constructor(private readonly models?:ContentModels,raw:unknown=defaults,
      private readonly plugins:readonly ContentPlugin[]=catalog,invalid?:Set<string>) {
    this.active=this.build(raw,undefined,invalid);
  }

  private release(providers:Iterable<Capabilities>,keep:Iterable<Capabilities>=[]) {
    const retained=new Set(keep);
    for (const candidate of this.staged.values()) {
      for (const provider of candidate) retained.add(provider);
    }
    for (const provider of new Set(providers)) {
      if (retained.has(provider) || !provider.close) continue;
      const work=Promise.resolve().then(()=>provider.close!()).catch(()=>{
        console.warn('内容插件资源释放失败。');
      }).finally(()=>this.closing.delete(work));
      this.closing.add(work);
    }
  }

  private build(raw:unknown,current?:ReturnType<typeof resolve>,invalid?:Set<string>) {
    const created:Capabilities[]=[];
    try {
      return resolve(raw,this.models,this.plugins,current,invalid,created);
    } catch (error) {
      this.release(created,current?.providers.values());
      throw error;
    }
  }

  async close() {
    if (!this.closed) {
      this.closed=true;
      this.listeners.clear();
      for (const discard of this.staged.keys()) discard();
      this.release(this.active.providers.values());
      this.active.providers.clear();
    }
    await Promise.all(this.closing);
  }

  get config() { return this.active.config; }
  get senderChoices() { return this.active.senderChoices; }
  sender<K extends keyof Senders>(kind:K) {
    const id=this.config.senders?.[kind];
    return id ? this.active.providers.get(id)?.send?.[kind] : undefined;
  }
  get retryImage() {
    const id=this.config.senders?.image;
    return id ? this.active.providers.get(id)?.retryImage : undefined;
  }
  get choices() { return this.active.choices; }
  controls(plugin:string) { return this.plugins.find(p=>p.id===plugin)?.controls; }
  get<K extends Kind>(kind:K):Resolvers[K]|undefined {
    const id=this.config.resolvers[kind];
    const provider:Partial<Resolvers>|undefined=id ? this.active.providers.get(id) : undefined;
    return provider?.[kind];
  }

  onChange(listener:()=>void) {
    this.listeners.add(listener);
    return ()=>this.listeners.delete(listener);
  }

  // Validate and construct all providers before writing or publishing a change.
  prepare(raw:unknown) {
    if (this.closed) throw Error('Content registry closed.');
    const previous=this.active;
    const next=this.build(raw,previous);
    const reused=new Set(previous.providers.values());
    const acquired=new Set([...next.providers.values()].filter(provider=>!reused.has(provider)));
    const discard=()=>{
      if (!this.staged.delete(discard)) return;
      this.release(acquired,this.active.providers.values());
    };
    this.staged.set(discard,acquired);
    const apply=()=>{
      if (this.active!==previous || !this.staged.has(discard)) {
        discard();
        throw Error('Stale content configuration.');
      }
      this.staged.delete(discard);
      this.active=next;
      for (const stale of this.staged.keys()) stale();
      this.release(previous.providers.values(),next.providers.values());
      for (const listener of this.listeners) listener();
    };
    return Object.assign(apply,{discard});
  }
}

export function openContentRegistry(models:ContentModels,file:string,warn:(ids:string[])=>void) {
  try {
    const invalid=new Set<string>();
    const registry=new ContentRegistry(models,readContentConfig(file,invalid),catalog,invalid);
    if (invalid.size) warn([...invalid]);
    return registry;
  }
  catch {
    warn([]);
    return new ContentRegistry(models,{...defaults,providers:{},senders:{audio:null,image:null,document:null},
      resolvers:{image:null,detail:null,document:null,card:null}});
  }
}
