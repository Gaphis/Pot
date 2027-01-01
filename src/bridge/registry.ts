import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { bridgeEnvironment } from '../shared/bridge-env.js';
import { lstatSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { BridgePlugin, BridgeRoute, BridgeRoutes, ModelBridge } from '../shared/bridge-contract.js';
import { agentRole, bridgeSelection,defaultConnectionTimeoutMs, inheritFrom, targetFor, type AgentRole } from '../shared/model-contract.js';
import { BridgeError, InputError } from '../shared/errors.js';
import { untilAborted } from '../shared/abort.js';
import { atomicText } from '../shared/storage.js';

const id=z.string().regex(/^[a-z][a-z0-9-]{0,47}$/).refine(k=>!Object.hasOwn(Object.prototype,k));
const options=z.record(z.string(),z.string().max(512));
const config=z.strictObject({
  enabled:z.array(id).min(1).max(16).refine(ids=>new Set(ids).size===ids.length),
  roles:z.partialRecord(agentRole,id).default({}),
  options:z.record(id,options).default({}),
});
const diskConfig=config.extend({options:z.record(id,z.unknown()).default({})});
type Settings=z.infer<typeof config>;
type Entry=BridgeRoute & {connection:ModelBridge};
// A handshake can be superseded while other candidates are still starting.
type Offline={route:BridgeRoute;failure:string;timer?:NodeJS.Timeout};
type Candidate={entry:Entry;valid:boolean};
const unavailable=(id:string):BridgeRoute=>({id,selection:{
  model:'unconfigured',provider:'unconfigured',reasoning:'none',ready:false,images:false,search:false,
}});

export class BridgeRegistry {
  private readonly plugins=new Map<string,BridgePlugin>();
  private readonly environments=new Map<string,NodeJS.ProcessEnv>();
  private readonly entries=new Map<string,Entry>();
  private readonly offline=new Map<string,Offline>();
  private readonly retained=new Map<string,Record<string,string>>();
  private readonly invalid=new Map<string,unknown>();
  private readonly pending=new Set<Promise<void>>();
  private readonly closing=new Set<Promise<void>>();
  private settings:Settings;
  private disk?:string;
  private healthRevision=0;
  private stopped=false;
  private readonly stop=new AbortController();
  private changing=false;
  // Opaque across worker generations, including identical initial settings.
  private revision=randomUUID();
  onChange?:(routes:BridgeRoutes,id:string,ready:boolean)=>void;

  constructor(plugins:readonly BridgePlugin[],private readonly file:string,private readonly imageCache?:string,
      env:NodeJS.ProcessEnv=process.env,private readonly retry=true,
      private readonly connectionTimeout=()=>defaultConnectionTimeoutMs) {
    for (const plugin of plugins) {
      const key=id.parse(plugin.id);
      if (this.plugins.has(key)) throw Error('Duplicate model bridge.');
      this.plugins.set(key,plugin);
      this.environments.set(key,bridgeEnvironment(env,plugin.environment));
    }
    this.disk=this.readDisk();
    const disk=diskConfig.parse(this.disk===undefined ? {enabled:['pi']} : JSON.parse(this.disk));
    const saved:Settings={...disk,options:{}};
    // A dormant plugin may have been removed since the last save. Do not
    // expose its options or accept new values for an uninstalled plugin.
    for (const [key,raw] of Object.entries(disk.options)) {
      const plugin=this.plugins.get(key);
      const known=new Set(plugin?.fields?.map(field=>field.key));
      // A bad current field must not erase valid, retired fields on repair.
      const fields=raw && typeof raw==='object' && !Array.isArray(raw) ? Object.entries(raw) : [];
      const old=Object.fromEntries(fields.filter(([field,value])=>
        !known.has(field) && typeof value==='string' && value.length<=512));
      if (Object.keys(old).length) this.retained.set(key,old);
      const parsed=options.safeParse(raw);
      if (!parsed.success) {
        this.invalid.set(key,raw);
        continue;
      }
      const values=parsed.data;
      // Fields that disappeared in an upgrade are never passed to the new
      // plugin. Retain them separately from current settings until cleanup.
      if (!plugin) this.retained.set(key,old);
      for (const field of Object.keys(old)) delete values[field];
      if (Object.keys(values).length) saved.options[key]=values;
    }
    this.settings=this.validate(saved,true);
  }

  private readDisk() {
    const info=lstatSync(this.file,{throwIfNoEntry:false});
    if (!info) return;
    if (!info.isFile() || info.size>65536) throw new InputError('模型桥配置文件无效。');
    return readFileSync(this.file,'utf8');
  }

  private validate(raw:unknown,boot=false) {
    const settings=config.parse(raw);
    for (const key of [...settings.enabled,...Object.keys(settings.options)]) {
      const plugin=this.plugins.get(key);
      if (!plugin && boot) continue;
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
    const saved:Record<string,unknown>={...settings.options};
    for (const [key,values] of this.retained) if (key!==remove) saved[key]={...values,...settings.options[key]};
    for (const [key,raw] of this.invalid) if (key!==remove && !Object.hasOwn(settings.options,key)) saved[key]=raw;
    const value=JSON.stringify({...settings,options:saved},null,2)+'\n';
    if (Buffer.byteLength(value)>65536) throw new InputError('模型桥设置过大。');
    if (this.readDisk()!==this.disk)
      throw new InputError('磁盘上的模型桥设置已变化，请重启机器人重新载入后再修改。');
    atomicText(this.file,value);
    this.disk=value;
    if (remove) this.retained.delete(remove);
    for (const key of this.invalid.keys()) if (key===remove || Object.hasOwn(settings.options,key)) this.invalid.delete(key);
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
      if (!slots.has(key)) slots.set(key,this.entries.get(key)??this.offline.get(key)?.route??unavailable(key));
      routes[role]=slots.get(key)!;
    }
    return routes;
  }

  private notify(key:string,ready:boolean,healthOnly=false) {
    if (healthOnly) this.healthRevision++;
    else this.revision=randomUUID();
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
      this.notify(id,candidate.valid,true);
    };
    return candidate;
  }

  private async open(key:string,settings:Settings):Promise<Candidate> {
    const plugin=this.plugins.get(key)!;
    if (this.stopped) throw new BridgeError('CANCELLED','Bridge registry closed.');
    let connection:ModelBridge|undefined;
    try {
      connection=plugin.create({
        environment:{...this.environments.get(key)},imageCache:this.imageCache,
        options:Object.freeze({...settings.options[key]}),
      });
      const candidate=this.watch(key,connection);
      const initial=candidate.entry;
      const timeout=this.connectionTimeout();
      const signal=AbortSignal.any([this.stop.signal,AbortSignal.timeout(timeout)]);
      const selection=await untilAborted(signal,()=>connection!.selection(timeout));
      if (candidate.entry===initial) {
        initial.selection=bridgeSelection.parse(selection);
        candidate.valid=true;
      }
      if (this.stopped || !connection.ready || !candidate.valid) throw new BridgeError('BRIDGE_EXIT','Bridge offline.');
      return candidate;
    } catch (error) {
      if (connection) await this.retire(connection);
      throw error;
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
    await Promise.all(this.settings.enabled.map(key=>this.bootstrap(key)));
  }

  // Retry an early process exit once before publishing the initial health.
  // Slow handshakes and subsequent attempts must not hold up the console.
  // After publication the bridge owns recovery.
  private async bootstrap(key:string,previous?:Offline,attempt=0) {
    const current=()=>!this.stopped && !this.entries.has(key) &&
      this.settings.enabled.includes(key) && this.offline.get(key)===previous;
    if (!current()) return;
    try {
      if (this.invalid.has(key)) throw new BridgeError('INVALID_OPTIONS','Invalid bridge options.');
      if (!this.plugins.has(key)) throw new BridgeError('MISSING_PLUGIN','Bridge not installed.');
      const started=Date.now();
      const candidate=await this.open(key,this.settings).catch(async error=>{
        if (previous || !this.retry || !(error instanceof BridgeError) || error.code!=='BRIDGE_EXIT' ||
            Date.now()-started>5000 || !current()) throw error;
        await delay(400,undefined,{signal:this.stop.signal});
        return this.open(key,this.settings);
      });
      if (!current()) return void this.retire(candidate.entry.connection);
      if (!candidate.valid || !candidate.entry.connection.ready) {
        this.retire(candidate.entry.connection);
        throw new BridgeError('BRIDGE_EXIT','Bridge offline.');
      }
      this.offline.delete(key);
      this.entries.set(key,candidate.entry);
    } catch (error) {
      if (!current()) return;
      const code=error instanceof BridgeError ? error.code :
        error instanceof DOMException && error.name==='TimeoutError' ? 'TIMEOUT' : 'INVALID_SELECTION';
      const failure=['TIMEOUT','BRIDGE_EXIT','MISSING_PLUGIN','INVALID_OPTIONS'].includes(code)?code:'INVALID_SELECTION';
      const recovering=this.retry && (failure==='BRIDGE_EXIT' || failure==='TIMEOUT');
      const item:Offline={route:{...unavailable(key),recovering},failure};
      this.offline.set(key,item);
      if (recovering) item.timer=setTimeout(()=>{
        this.track(this.bootstrap(key,item,attempt+1));
      },Math.min(60000,1000*2**Math.min(6,attempt))).unref();
    }
    if (previous) this.notify(key,this.entries.has(key),true);
  }

  snapshot() {
    const ids=new Set([...this.plugins.keys(),...this.settings.enabled,...this.invalid.keys()]);
    const plugins=[...ids].map(id=>{
      const plugin=this.plugins.get(id);
      const offline=this.offline.get(id);
      const entry=this.entries.get(id);
      const roles=entry && agentRole.options.filter(role=>targetFor(entry.selection,role).ready);
      return {id,label:plugin?.label??id,installed:!!plugin,fields:plugin?.fields,roles,failure:this.invalid.has(id)?'INVALID_OPTIONS':offline?.failure,
        recovering:!!(entry?.recovering || offline?.route.recovering),
        ready:!!entry?.connection.ready && !!roles?.length};
    });
    const retainedOptions=[...new Set([...this.retained.keys(),...this.invalid.keys()])];
    return {revision:this.revision,healthRevision:this.healthRevision,settings:structuredClone(this.settings),retainedOptions,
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
      if (!this.retained.has(request.removeOptions) && !this.invalid.has(request.removeOptions)) throw new InputError('未找到该桥的遗留设置。');
      this.persist(this.settings,request.removeOptions);
      this.notify('routes',true);
      return;
    }
    const next='settings' in request ? this.validate(request.settings) : this.settings;
    const restart='restart' in request ? request.restart : undefined;
    if (next.enabled.some(key=>this.invalid.has(key) && !Object.hasOwn(next.options,key) &&
        (key===restart || !this.settings.enabled.includes(key))))
      throw new InputError('请先修复或清除该模型桥的无效设置。');
    if (restart && (!next.enabled.includes(restart) || !this.plugins.has(restart))) throw new InputError('此模型桥未启用。');
    this.changing=true;
    const replacements=new Map<string,Candidate>();
    try {
      const starts=next.enabled.filter(key=>key===restart || !this.settings.enabled.includes(key) ||
        JSON.stringify(next.options[key])!==JSON.stringify(this.settings.options[key]));
      const affected=new Set([...starts,...this.settings.enabled.filter(key=>!next.enabled.includes(key))]);
      for (const role of agentRole.options) {
        const parent=inheritFrom[role];
        const target=next.roles[role] ?? (parent && next.roles[parent]) ?? next.enabled[0]!;
        if (target!==this.assigned(role)) {affected.add(this.assigned(role));affected.add(target);}
      }
      const original=Array.from(affected,key=>[key,this.entries.get(key)] as const);
      const results=await Promise.allSettled(starts.map(async key=>replacements.set(key,await this.open(key,next))));
      if (results.some(r=>r.status==='rejected') || this.stopped || request.revision!==this.revision ||
          original.some(([key,entry])=>this.entries.get(key)!==entry) ||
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
      for (const [key,item] of this.offline) {
        if (!next.enabled.includes(key) || replacements.has(key)) {
          clearTimeout(item.timer);
          this.offline.delete(key);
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
    for (const item of this.offline.values()) clearTimeout(item.timer);
    this.offline.clear();
    this.onChange=undefined;
    for (const {connection} of this.entries.values()) this.retire(connection);
    this.entries.clear();
    await Promise.allSettled(this.pending);
    await Promise.all(this.closing);
  }
}
