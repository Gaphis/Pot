import { randomUUID } from 'node:crypto';
import { bridgeEnvironment } from '../shared/bridge-env.js';
import { lstatSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { BridgePlugin, BridgeRoute, BridgeRoutes, ModelBridge } from '../shared/bridge-contract.js';
import { agentRole, bridgeSelection, inheritFrom, targetFor, type AgentRole } from '../shared/model-contract.js';
import { BridgeError, InputError } from '../shared/errors.js';
import { untilAborted } from '../shared/abort.js';
import { atomicText } from '../shared/storage.js';

const id=z.string().regex(/^[a-z][a-z0-9-]{0,47}$/).refine(k=>!Object.hasOwn(Object.prototype,k));
const config=z.strictObject({
  enabled:z.array(id).min(1).max(16).refine(ids=>new Set(ids).size===ids.length),
  roles:z.partialRecord(agentRole,id).default({}),
  options:z.record(id,z.record(z.string(),z.string().max(512))).default({}),
});
type Settings=z.infer<typeof config>;
type Entry=BridgeRoute & {connection:ModelBridge};
// A handshake can be superseded while other candidates are still starting.
type Candidate={entry:Entry;valid:boolean};
const unavailable=(id:string):BridgeRoute=>({id,selection:{
  model:'unconfigured',provider:'unconfigured',reasoning:'none',ready:false,images:false,search:false,
}});

export class BridgeRegistry {
  private readonly plugins=new Map<string,BridgePlugin>();
  private readonly environments=new Map<string,NodeJS.ProcessEnv>();
  private readonly entries=new Map<string,Entry>();
  private readonly retained=new Map<string,Record<string,string>>();
  private readonly pending=new Set<Promise<void>>();
  private readonly closing=new Set<Promise<void>>();
  private settings:Settings;
  private stopped=false;
  private readonly stop=new AbortController();
  private changing=false;
  // Opaque across worker generations, including identical initial settings.
  private revision=randomUUID();
  onChange?:(routes:BridgeRoutes,id:string,ready:boolean)=>void;

  constructor(plugins:readonly BridgePlugin[],private readonly file:string,private readonly imageCache?:string,
      env:NodeJS.ProcessEnv=process.env,private readonly retry=true) {
    for (const plugin of plugins) {
      const key=id.parse(plugin.id);
      if (this.plugins.has(key)) throw Error('Duplicate model bridge.');
      this.plugins.set(key,plugin);
      this.environments.set(key,bridgeEnvironment(env,plugin.environment));
    }
    const info=lstatSync(file,{throwIfNoEntry:false});
    if (info && (!info.isFile() || info.size>65536)) throw Error('Invalid bridge settings.');
    const saved=config.parse(info ? JSON.parse(readFileSync(file,'utf8')) : {enabled:['pi']});
    // A dormant plugin may have been removed since the last save. Do not
    // expose its options or accept new values for an uninstalled plugin.
    for (const [key,values] of Object.entries(saved.options)) {
      if (this.plugins.has(key) || saved.enabled.includes(key)) continue;
      this.retained.set(key,values);
      delete saved.options[key];
    }
    this.settings=this.validate(saved);
  }

  private validate(raw:unknown) {
    const settings=config.parse(raw);
    for (const key of [...settings.enabled,...Object.keys(settings.options)]) {
      const plugin=this.plugins.get(key);
      if (!plugin) throw new InputError('未安装指定的模型桥。');
      const fields=new Set(plugin.fields?.map(field=>field.key));
      for (const name of Object.keys(settings.options[key]??{}))
        if (!fields.has(name)) throw new InputError('未知的模型桥设置。');
    }
    if (Object.values(settings.roles).some(key=>!settings.enabled.includes(key)))
      throw new InputError('角色只能使用已启用的模型桥。');
    return settings;
  }

  private persist(settings:Settings,remove?:string) {
    const options={...settings.options};
    for (const [key,values] of this.retained) if (key!==remove) options[key]=values;
    const value=JSON.stringify({...settings,options},null,2)+'\n';
    if (Buffer.byteLength(value)>65536) throw new InputError('模型桥设置过大。');
    atomicText(this.file,value);
    if (remove) this.retained.delete(remove);
  }

  connection(key:string) { return this.entries.get(key)?.connection; }

  private assigned(role:AgentRole) {
    const {roles,enabled}=this.settings;
    const parent=inheritFrom[role];
    return roles[role] ?? (parent && roles[parent]) ?? enabled[0]!;
  }

  routes():BridgeRoutes {
    const routes={} as Record<AgentRole,BridgeRoute>;
    const slots=new Map<string,BridgeRoute>();
    for (const role of agentRole.options) {
      const key=this.assigned(role);
      if (!slots.has(key)) slots.set(key,this.entries.get(key)??unavailable(key));
      routes[role]=slots.get(key)!;
    }
    return routes;
  }

  private notify(key:string,ready:boolean) {
    this.revision=randomUUID();
    this.onChange?.(this.routes(),key,ready);
  }

  private watch(id:string,connection:ModelBridge):Candidate {
    const candidate:Candidate={entry:{...unavailable(id),connection},valid:false};
    connection.onHealth=(ready,next)=>{
      if (this.stopped) return;
      const parsed=ready && bridgeSelection.safeParse(next);
      candidate.valid=!!parsed && parsed.success;
      candidate.entry={id,connection,recovering:!ready,
        selection:parsed && parsed.success ? parsed.data : unavailable(id).selection};
      // Before publication only the candidate changes. Afterwards replace
      // this generation alone and invalidate old calls on this bridge.
      if (this.entries.get(id)?.connection!==connection) return;
      this.entries.set(id,candidate.entry);
      this.notify(id,candidate.valid);
    };
    return candidate;
  }

  private async open(key:string,settings:Settings):Promise<Candidate> {
    const plugin=this.plugins.get(key)!;
    for (let attempt=0;;attempt++) {
      if (this.stopped) throw new BridgeError('CANCELLED','Bridge registry closed.');
      let connection:ModelBridge|undefined;
      try {
        connection=plugin.create({
          environment:{...this.environments.get(key)},imageCache:this.imageCache,
          options:Object.freeze({...settings.options[key]}),
        });
        const candidate=this.watch(key,connection);
        const initial=candidate.entry;
        const signal=AbortSignal.any([this.stop.signal,AbortSignal.timeout(13_000)]);
        const selection=await untilAborted(signal,()=>connection!.selection());
        if (candidate.entry===initial) {
          initial.selection=bridgeSelection.parse(selection);
          candidate.valid=true;
        }
        if (this.stopped || !connection.ready || !candidate.valid) throw new BridgeError('BRIDGE_EXIT','Bridge offline.');
        return candidate;
      } catch (error) {
        if (connection) await this.retire(connection);
        if (attempt || this.changing || !this.retry || !(error instanceof BridgeError) ||
            !['BRIDGE_EXIT','TIMEOUT'].includes(error.code)) throw error;
        await delay(400);
      }
    }
  }

  // Include both the initial handshake and rollback in the shutdown barrier.
  private track(work:Promise<void>) {
    this.pending.add(work);
    const release=()=>this.pending.delete(work);
    void work.then(release,release);
    return work;
  }

  start() {
    return this.track(this.startAll());
  }

  private async startAll() {
    await Promise.all(this.settings.enabled.map(async key=>{
      try {
        const {entry,valid}=await this.open(key,this.settings);
        if (this.stopped || !valid || !entry.connection.ready) this.retire(entry.connection);
        else this.entries.set(key,entry);
      } catch { /* Keep the other bridges and management UI usable. */ }
    }));
  }

  snapshot() {
    const plugins=[...this.plugins.values()].map(plugin=>{
      const entry=this.entries.get(plugin.id);
      const roles=entry && agentRole.options.filter(role=>targetFor(entry.selection,role).ready);
      return {id:plugin.id,label:plugin.label,fields:plugin.fields,roles,recovering:!!entry?.recovering,
        ready:!!entry?.connection.ready && !!roles?.length};
    });
    return {revision:this.revision,settings:structuredClone(this.settings),retainedOptions:[...this.retained.keys()],
      plugins,roles:agentRole.options,inheritFrom};
  }

  private retire(connection:ModelBridge) {
    connection.onHealth=undefined;
    const closing=Promise.resolve().then(()=>connection.close()).catch(()=>{}).finally(()=>this.closing.delete(closing));
    this.closing.add(closing);
    return closing;
  }

  // Open replacements before publishing a new routing table. A bad handshake
  // or failed atomic write leaves the previous generation serving requests.
  change(body:unknown,deadline?:number) {
    return this.track(this.apply(body,deadline));
  }

  private async apply(body:unknown,deadline?:number) {
    const request=z.union([
      z.strictObject({revision:z.uuid(),restart:id}),
      z.strictObject({revision:z.uuid(),settings:config}),
      z.strictObject({revision:z.uuid(),removeOptions:id}),
    ]).parse(body);
    if (this.changing || this.stopped || request.revision!==this.revision || (deadline && Date.now()>=deadline))
      throw new InputError('模型桥状态已变化，请刷新后重试。');
    if ('removeOptions' in request) {
      if (!this.retained.has(request.removeOptions)) throw new InputError('未找到该桥的遗留设置。');
      this.persist(this.settings,request.removeOptions);
      this.notify('routes',true);
      return;
    }
    const next='settings' in request ? this.validate(request.settings) : this.settings;
    const restart='restart' in request ? request.restart : undefined;
    if (restart && !next.enabled.includes(restart)) throw new InputError('此模型桥未启用。');
    this.changing=true;
    const replacements=new Map<string,Candidate>();
    try {
      const starts=next.enabled.filter(key=>key===restart || !this.settings.enabled.includes(key) ||
        JSON.stringify(next.options[key])!==JSON.stringify(this.settings.options[key]));
      const results=await Promise.allSettled(starts.map(async key=>replacements.set(key,await this.open(key,next))));
      if (results.some(r=>r.status==='rejected') || this.stopped || request.revision!==this.revision ||
          [...replacements.values()].some(c=>!c.valid || !c.entry.connection.ready) ||
          (deadline && Date.now()>=deadline))
        throw new InputError('模型桥启动失败或状态已变化，原配置未改动。');
      if (!restart) this.persist(next);
      for (const [key,entry] of this.entries) {
        if (!next.enabled.includes(key) || replacements.has(key)) {
          this.entries.delete(key);
          this.retire(entry.connection);
        }
      }
      this.settings=next;
      for (const {entry} of replacements.values()) this.entries.set(entry.id,entry);
      replacements.clear();
      this.notify(restart??'routes',true);
    } finally {
      for (const {entry} of replacements.values()) this.retire(entry.connection);
      this.changing=false;
    }
  }

  async close() {
    this.stopped=true;
    this.stop.abort();
    this.onChange=undefined;
    for (const {connection} of this.entries.values()) this.retire(connection);
    this.entries.clear();
    await Promise.allSettled(this.pending);
    await Promise.all(this.closing);
  }
}
