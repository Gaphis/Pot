import { abbreviated,aggregate } from './dependencies.js';
import { ConnectionBudget } from './connections.js';
import { taskLimits,type TaskLimits } from './limits.js';
import type { TaskExecution } from './api.js';
import { randomUUID } from 'node:crypto';
import { BridgeError } from '../../shared/errors.js';
import { sourceKey } from '../../shared/storage.js';
import { untilAborted } from '../../shared/abort.js';
import type { Message } from '../contracts.js';
import type { Progress } from '../delegations.js';
import { toolModel, permitted,type ToolPolicy,type TaskReuseOptions } from '../tool-policy.js';
import { taskKey,type TaskConnection,type TaskType } from './api.js';
import { toolLoop,type Mission,type TaskModel } from './tool-loop.js';

const revoked=()=>new BridgeError('TOOL_POLICY_CHANGED','Task authorization changed.');

export class TaskAgent {
  private lease?:Awaited<ReturnType<ConnectionBudget['acquire']>>;
  private opening?:Promise<void>;
  private cleanup?:()=>Promise<void>;
  private rounds=0;
  private session=randomUUID();
  private connection?:TaskConnection;
  private readonly controller=new AbortController();
  private previous?:string;
  private readonly sources=new Set<string>();
  private idle?:NodeJS.Timeout;
  private busy=false;
  private retiring=false;
  retireAfterRun() {this.retiring=true;}
  get retired() {return this.retiring;}
  get running() {return this.busy;}
  constructor(readonly group:string,readonly key:string,readonly reuse:boolean,
      private readonly budget:ConnectionBudget,readonly type?:TaskType,private readonly options?:TaskReuseOptions) {}

  compatible(options?:TaskReuseOptions) {
    return this.options?.session===options?.session && this.options?.summary===options?.summary &&
      this.options?.catalog===options?.catalog;
  }

  stale(limit:number) {
    // Legacy boolean-only policies rotate the whole agent at the bound.
    return !!this.type && (this.connection?.closed || (!this.options && this.rounds>=limit));
  }

  begin(limit:number) {
    if (!this.type) return;
    const rotate=this.rounds>=limit;
    if (rotate || this.options?.session===false) this.session=randomUUID();
    if (rotate || this.options?.summary===false) {
      this.previous=undefined;
      this.ticket=undefined;
      this.sources.clear();
    }
    if (rotate) this.rounds=0;
  }

  private ticket?:string;
  remember(keys:ReadonlySet<string>|undefined,ticket?:string) {
    const parent=this.ticket;
    this.ticket=ticket;
    if (keys) for (const key of keys) this.sources.add(key);
    return parent;
  }

  dependsOn(keys:ReadonlySet<string>) {
    if (!keys.size) return false;
    return this.sources.has(aggregate) || [...keys].some(key=>this.sources.has(key) || this.sources.has(abbreviated(key)));
  }

  async close() {
    clearTimeout(this.idle);
    if (this.busy) this.controller.abort(revoked());
    this.previous=undefined;
    this.sources.clear();
    // Keep failed closes out of the idle eviction pool. A late or failed
    // handshake may already own a transport even without a connection.
    this.lease?.activate();
    await this.opening?.catch(()=>{});
    if (this.connection) await this.connection.close();
    else await this.cleanup?.();
    this.connection=undefined;
    this.cleanup=undefined;
    this.lease?.release();
  }

  async execute<T>(parent:AbortSignal,run:(signal:AbortSignal,session:string)=>Promise<T>,release:()=>void,valid?:()=>boolean) {
    if (this.busy) throw new BridgeError('BUSY','Task already running.');
    this.busy=true;
    clearTimeout(this.idle);
    const signals=[parent,this.controller.signal];
    if (this.type) signals.push(AbortSignal.timeout(this.type.timeoutMs));
    const signal=AbortSignal.any(signals);
    try {
      signal.throwIfAborted();
      this.lease?.activate();
      if (this.type && !this.connection) {
        const type=this.type;
        this.opening=(async()=>{
          this.lease=await this.budget.acquire(type.source.serviceKey??type.provider,signal,release);
          signal.throwIfAborted();
          if (!valid?.()) throw revoked();
          this.connection=await type.source.open(signal,close=>{this.cleanup=close;});
        })();
        await untilAborted(signal,()=>this.opening!);
      }
      if (valid && !valid()) throw revoked();
      const result=await (this.type ? untilAborted(signal,()=>run(signal,this.session)) : run(signal,this.session));
      signal.throwIfAborted();
      return result;
    } finally {
      this.busy=false;
      if (!this.controller.signal.aborted && this.reuse && !this.retiring) {
        this.idle=setTimeout(release,(this.type?.idleMinutes??15)*60000).unref();
        this.lease?.idle();
      }
    }
  }

  async external(model:TaskModel,mission:Mission,ids:readonly string[],signal:AbortSignal,
      check:()=>void,progress:Progress) {
    const type=this.type;
    if (!type || type.id!==mission.type) throw revoked();
    for (const id of ids) this.sources.add(sourceKey(this.group,id));
    check();
    progress('discovering');
    if (!this.connection || this.connection.closed) throw revoked();
    const tools=await this.connection.discover(signal,{reuseCatalog:this.options?.catalog!==false});
    check();
    const summary=await toolLoop(model,this.session,mission,this.previous,tools,
      mission.publicQuery ? 1 : type.maxSteps,signal,check,progress);
    check();
    this.rounds++;
    if (this.reuse && this.options?.summary!==false) this.previous=summary;
    return summary;
  }
}

// Hosts retain an instance only within its room, requester, capability,
// model route and policy. Each execution gets an independent abort signal.
export class TaskAgents {
  private readonly agents=new Map<string,TaskAgent>();
  get unconfirmedCloses() {return this.budget.unconfirmedCloses;}
  constructor(private readonly policy:ToolPolicy,private readonly model:TaskModel,
      readonly types:readonly TaskType[],private readonly defaults:Record<string,boolean>,
      private readonly limits:TaskLimits=taskLimits.parse({}),changed:()=>void=()=>{},
      private readonly budget=new ConnectionBudget(limits,changed)) {}
  get connections(){return this.budget.size;}
  resize(){this.budget.resize();}

  available(group:string) {
    if (!this.types.length || !this.model.roleReady('task')) return [];
    return this.types.filter(t=>this.allowed(group,t.id)).map(({id,description})=>({id,description}));
  }

  publicLookups(group:string) {
    const types=this.available(group);
    return types.filter(t=>this.types.some(item=>item.id===t.id && item.publicLookup));
  }

  allowed(group:string,id:string) {
    return this.types.some(t=>t.id===id) && [toolModel(this.model),toolModel(this.model,'task')].every(model=>permitted(this.policy,group,'delegate_task',model) &&
      permitted(this.policy,group,taskKey(id),model));
  }

  private release(id:string,agent:TaskAgent) {
    if (this.agents.get(id)!==agent) return;
    this.agents.delete(id);
    this.budget.dispose(agent);
  }

  retryClosing() {return this.budget.retryClosing();}

  run<T>(key:string,message:Pick<Message,'groupId'|'userId'>,signal:AbortSignal,work:(signal:AbortSignal,execution?:TaskExecution)=>Promise<T>,
      tracking?:{ticket?:string;inherit:(parent:string)=>void;dependencies?:ReadonlySet<string>;allowed:()=>boolean},isolated=false) {
    const type=this.types.find(t=>taskKey(t.id)===key);
    if (!type && !Object.hasOwn(this.defaults,key)) return work(signal);
    const route=type && this.prepare(message,type.id);
    const valid=()=>tracking?.allowed()!==false && (!route || route.valid());
    const {groupId,userId}=message;
    const reuse=!isolated && (this.policy.reuse?.[key]??type?.reuse??this.defaults[key]??false);
    const options=type && this.policy.taskReuse?.[key];
    const id=JSON.stringify([groupId,userId,key,this.model.mainModelKey,this.model.taskModelKey,this.policy.providers[key]]);
    let prior=isolated?undefined:this.agents.get(id);
    if (prior && !prior.running && (!reuse || prior.retired || !prior.compatible(options) || prior.stale(this.limits.reuseTurns))) {
      this.release(id,prior);
      prior=undefined;
    }
    // A nested tool must never tear down an occupied agent or enqueue
    // behind its own worker. Use an independent execution in that case.
    const cached=reuse && !prior?.running;
    const agent=(cached && prior) || new TaskAgent(groupId,key,cached,this.budget,type,options);
    agent.begin(this.limits.reuseTurns);
    const handle=cached?id:randomUUID();
    this.agents.set(handle,agent);
    const release=()=>this.release(handle,agent);
    return agent.execute(signal,(abort,session)=>{
      if (type && tracking) {
        const prior=agent.remember(tracking.dependencies,tracking.ticket);
        if (prior) tracking.inherit(prior);
      }
      const perform:TaskExecution['perform']=type && ((mission,ids,signal,progress,allowed)=>{
        const check=()=>{
          signal.throwIfAborted();
          if (!valid?.() || !allowed()) throw revoked();
        };
        return agent.external(this.model,mission,ids,signal,check,progress);
      });
      return work(abort,{session,perform,freshScope:reuse?undefined:session});
    },release,valid).then(value=>{
      if (!cached || agent.retired || this.policy.reuse?.[key]===false || !agent.compatible(this.policy.taskReuse?.[key])) release();
      return value;
    },error=>{release();throw error;});
  }

  prepare(message:Pick<Message,'groupId'>,type:string) {
    const {groupId}=message;
    const route=this.model.taskModelKey;
    const main=this.model.mainModelKey;
    const valid=()=>this.allowed(groupId,type) && this.model.mainModelKey===main &&
      this.model.taskModelKey===route && this.model.roleReady('task');
    if (!valid()) throw revoked();
    return {valid};
  }

  revoke(group:string,keys:ReadonlySet<string>) {
    for (const [id,agent] of this.agents)
      if (agent.group===group && agent.dependsOn(keys)) this.release(id,agent);
  }
  refresh() {
    for (const [id,agent] of this.agents) {
      const allowed=agent.type ? this.allowed(agent.group,agent.type.id)
        : permitted(this.policy,agent.group,agent.key,toolModel(this.model));
      const reuse=this.policy.reuse?.[agent.key]??agent.type?.reuse??this.defaults[agent.key]??false;
      if (!allowed) this.release(id,agent);
      else if (agent.reuse && (!reuse || !agent.compatible(this.policy.taskReuse?.[agent.key]))) {
        // A second settings save must never revive this generation.
        if (agent.running) agent.retireAfterRun();
        else this.release(id,agent);
      }
    }
  }

  clear(matches:(group:string)=>boolean,preserve?:string) {
    for (const [id,agent] of this.agents) if (agent.key!==preserve && matches(agent.group)) this.release(id,agent);
  }
  closed() {return this.budget.closed();}
}
