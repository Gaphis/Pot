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
const unavailable=(id:string):BridgeRoute=>({id,selection:{
  model:'unconfigured',provider:'unconfigured',reasoning:'none',ready:false,images:false,search:false,
}});

export class BridgeRegistry {
  private readonly plugins=new Map<string,BridgePlugin>();
  private readonly environments=new Map<string,NodeJS.ProcessEnv>();
  private readonly entries=new Map<string,Entry>();
  private readonly closing=new Set<Promise<void>>();
  private settings:Settings;
  private stopped=false;
  private readonly stop=new AbortController();
  private changing=false;
  private revision=0;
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
    this.settings=this.validate(info?JSON.parse(readFileSync(file,'utf8')):{enabled:['pi']});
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
    if (Buffer.byteLength(JSON.stringify(settings,null,2))>65535) throw new InputError('模型桥设置过大。');
    return settings;
  }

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
    this.revision++;
    this.onChange?.(this.routes(),key,ready);
  }

  private async open(key:string,settings:Settings):Promise<Entry> {
    const plugin=this.plugins.get(key)!;
    for (let attempt=0;;attempt++) {
      if (this.stopped) throw new BridgeError('CANCELLED','Bridge registry closed.');
      let connection:ModelBridge|undefined;
      try {
        connection=plugin.create({
          environment:{...this.environments.get(key)},imageCache:this.imageCache,
          options:Object.freeze({...settings.options[key]}),
        });
        const signal=AbortSignal.any([this.stop.signal,AbortSignal.timeout(13_000)]);
        const selection=bridgeSelection.parse(await untilAborted(signal,()=>connection!.selection()));
        if (this.stopped || !connection.ready) throw new BridgeError('BRIDGE_EXIT','Bridge offline.');
        return {id:key,connection,selection};
      } catch (error) {
        await connection?.close().catch(()=>{});
        if (attempt || this.changing || !this.retry || !(error instanceof BridgeError) ||
            !['BRIDGE_EXIT','TIMEOUT'].includes(error.code)) throw error;
        await delay(400);
      }
    }
  }

  private install(entry:Entry) {
    const {id,connection}=entry;
    this.entries.set(id,entry);
    connection.onHealth=(ready,next)=>{
      const current=this.entries.get(id);
      if (this.stopped || current?.connection!==connection) return;
      const selection=ready && bridgeSelection.safeParse(next);
      // Replace only this generation. Other instances keep in-flight calls,
      // cooldowns and cached sessions, even for the same provider/model.
      this.entries.set(id,{id,connection,selection:selection && selection.success
        ? selection.data : unavailable(id).selection});
      this.notify(id,!!selection && selection.success);
    };
  }

  async start() {
    await Promise.all(this.settings.enabled.map(async key=>{
      try { this.install(await this.open(key,this.settings)); }
      catch { /* Keep the other bridges and management UI usable. */ }
    }));
  }

  snapshot() {
    return {revision:this.revision,settings:structuredClone(this.settings),plugins:[...this.plugins.values()].map(plugin=>{
      const entry=this.entries.get(plugin.id);
      const roles=entry && agentRole.options.filter(role=>targetFor(entry.selection,role).ready);
      return {id:plugin.id,label:plugin.label,fields:plugin.fields,roles,
        ready:!!entry?.connection.ready && !!roles?.length};
    }),roles:agentRole.options,inheritFrom};
  }

  private retire(connection:ModelBridge) {
    connection.onHealth=undefined;
    const closing=connection.close().catch(()=>{}).finally(()=>this.closing.delete(closing));
    this.closing.add(closing);
  }

  // Open replacements before publishing a new routing table. A bad handshake
  // or failed atomic write leaves the previous generation serving requests.
  async change(body:unknown,deadline?:number) {
    const request=z.union([
      z.strictObject({revision:z.int(),restart:id}),
      z.strictObject({revision:z.int(),settings:config}),
    ]).parse(body);
    if (this.changing || this.stopped || request.revision!==this.revision || (deadline && Date.now()>=deadline))
      throw new InputError('模型桥状态已变化，请刷新后重试。');
    const next='settings' in request ? this.validate(request.settings) : this.settings;
    const restart='restart' in request ? request.restart : undefined;
    if (restart && !next.enabled.includes(restart)) throw new InputError('此模型桥未启用。');
    this.changing=true;
    const replacements=new Map<string,Entry>();
    try {
      const starts=next.enabled.filter(key=>key===restart || !this.settings.enabled.includes(key) ||
        JSON.stringify(next.options[key])!==JSON.stringify(this.settings.options[key]));
      const results=await Promise.allSettled(starts.map(async key=>replacements.set(key,await this.open(key,next))));
      if (results.some(r=>r.status==='rejected') || this.stopped || request.revision!==this.revision ||
          (deadline && Date.now()>=deadline))
        throw new InputError('模型桥启动失败或状态已变化，原配置未改动。');
      if (!restart) atomicText(this.file,JSON.stringify(next,null,2)+'\n');
      for (const [key,entry] of this.entries) {
        if (!next.enabled.includes(key) || replacements.has(key)) {
          this.entries.delete(key);
          this.retire(entry.connection);
        }
      }
      this.settings=next;
      for (const entry of replacements.values()) this.install(entry);
      replacements.clear();
      this.notify(restart??'routes',true);
    } finally {
      for (const entry of replacements.values()) this.retire(entry.connection);
      this.changing=false;
    }
  }

  async close() {
    this.stopped=true;
    this.stop.abort();
    this.onChange=undefined;
    for (const {connection} of this.entries.values()) this.retire(connection);
    this.entries.clear();
    await Promise.all(this.closing);
  }
}
