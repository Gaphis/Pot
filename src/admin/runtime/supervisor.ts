import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Socket } from 'node:net';
import { bridgeMutationTimeoutMs,mutationTimeoutMs, shutdownBudget, workerLimit, Unavailable, type ControlMessage, OneBotRecovery, type Health, type Query, type Result, type RuntimeMessage } from './ipc.js';
import { forceKill } from '../process-tree.js';

type Phase='starting'|'ready'|'draining'|'saving'|'backoff'|'stopping';
type Pending={resolve:(r:Result)=>void; reject:(e:Error)=>void; timer:NodeJS.Timeout};
const maxPending=64;
const entry=new URL('./worker.js',import.meta.url);

// One owner of the process lifecycle. Only the previous child's close
// event can admit a replacement. Requests never migrate between workers.
export class BotSupervisor {
  private child?:ChildProcess;
  readonly #onebot=new OneBotRecovery();
  private phase:Phase='starting';
  private readonly controlId=randomUUID();
  private generation=randomUUID();
  private health?:Health;
  private attempts=0;
  private started=0;
  private retryAt?:number;
  private wake?:NodeJS.Timeout;
  private deadline?:NodeJS.Timeout;
  private nextId=0;
  private readonly pending=new Map<number,Pending>();
  private readonly log:{time:number;text:string}[]=[];
  private closed?:Promise<void>;
  private replacing=false;
  private outdated=false;

  constructor(
    private readonly env:NodeJS.ProcessEnv,
    private readonly args:string[],
    private readonly announce:()=>void,
    private readonly checkBuild:()=>boolean=()=>true,
  ) {}

  get requiresFullRestart() { return this.outdated; }
  private compatible() {
    this.outdated=!this.checkBuild();
    if (this.outdated) this.record('管理程序或通信协议已更新，或构建不完整。请完整重启 Pot。');
    return !this.outdated;
  }

  get instanceId() { return this.generation; }
  get ready() { return this.phase==='ready'; }
  get canRestart() { return this.ready || this.phase==='backoff'; }

  snapshot() {
    return {controlId:this.controlId,phase:this.phase,requiresFullRestart:this.outdated,retryAt:this.retryAt,
      startedAt:this.ready ? this.started : undefined,events:this.log};
  }

  status() {
    return {
      ...this.health, instanceId:this.generation,
      modelReady:this.ready && !!this.health?.modelReady,
      runtime:this.snapshot(),
    };
  }

  clearLog() { this.log.length=0; }

  private record(text:string) {
    this.log.push({text,time:Date.now()});
    if (this.log.length>12) this.log.shift();
  }

  private failRequests() {
    for (const {timer,reject} of this.pending.values()) {
      clearTimeout(timer);
      reject(new Unavailable());
    }
    this.pending.clear();
  }

  private expire(child:ChildProcess,ms:number) {
    clearTimeout(this.deadline);
    this.deadline=setTimeout(()=>{
      if (child!==this.child) return;
      this.record('机器人进程未按时响应，正在终止旧实例。');
      forceKill(child);
    },ms);
  }

  start() {
    if (this.child || this.phase==='stopping') return;
    clearTimeout(this.wake);
    this.retryAt=undefined;
    if (!this.compatible()) {
      this.phase='backoff';
      this.announce();
      return;
    }
    this.phase='starting';
    this.record('正在启动机器人进程。');
    let child:ChildProcess;
    try {
      child=fork(entry,this.args,{
        env:this.env,execArgv:[],serialization:'advanced',windowsHide:true,
        stdio:['ignore','inherit','inherit','ipc'],
      });
    } catch {
      this.retry();
      return;
    }
    this.child=child;
    this.expire(child,30000);
    child.on('message',(message:RuntimeMessage)=>{
      if (this.child!==child || this.phase==='stopping') return;
      switch(message.type) {
        case 'connecting':
          if (this.phase==='starting' && Number.isInteger(message.timeoutMs) && message.timeoutMs>0 && message.timeoutMs<=300000)
            this.expire(child,message.timeoutMs+15000);
          break;
        case 'boot': {
          if (this.phase!=='starting') return;
          const restore:ControlMessage={type:'restore',onebot:this.#onebot.session};
          if (child.connected) child.send(restore,()=>{ /* the startup deadline owns failure */ });
          break;
        }
        case 'onebot':
          if (this.phase==='ready' || this.phase==='starting' || this.phase==='draining')
            this.#onebot.update(message.session);
          break;
        case 'ready':
          if (this.phase!=='starting') return;
          clearTimeout(this.deadline);
          this.started=Date.now();
          this.generation=randomUUID();
          this.health=message.health;
          this.phase='ready';
          this.record('机器人进程已就绪。');
          this.announce();
          break;
        case 'health':
          if (this.ready) this.health=message.health;
          break;
        case 'response': {
          const call=this.pending.get(message.id);
          if (!call || !this.ready) return;
          clearTimeout(call.timer);
          this.pending.delete(message.id);
          call.resolve(message.result);
          break;
        }
        case 'restart':
          if (this.ready) this.restart();
          break;
        case 'saving':
          if (this.phase!=='draining') return;
          this.phase='saving';
          this.record(message.expired ? '等待任务超时，正在取消剩余任务并保存状态。' : '正在保存状态并断开连接。');
          break;
        case 'failed':
          this.record(message.stage==='start' ? '机器人启动失败，请检查本机配置和构建文件。' : '机器人关闭时出现错误。');
          break;
      }
    });
    child.on('error',()=>{
      if (this.child===child) this.record('机器人进程或通信通道异常。');
    });
    child.once('disconnect',()=>{
      if (this.child!==child) return;
      this.failRequests();
      if (this.ready || this.phase==='starting') {
        this.phase='saving';
        this.expire(child,10000);
      }
    });
    child.once('close',()=>{
      if (this.child!==child) return;
      clearTimeout(this.deadline);
      this.failRequests();
      this.child=undefined;
      if (this.phase==='stopping') return;
      if (this.replacing) {
        this.replacing=false;
        this.start();
      } else this.retry();
    });
  }

  private retry() {
    if (this.phase==='stopping') return;
    if (this.started && Date.now()-this.started>=60000) this.attempts=0;
    this.started=0;
    const seconds=Math.min(60,2**Math.min(6,this.attempts++));
    this.phase='backoff';
    this.retryAt=Date.now()+seconds*1000;
    this.record('机器人进程已退出，'+seconds+' 秒后自动重试。');
    this.wake=setTimeout(()=>this.start(),seconds*1000);
    this.announce();
  }

  restart() {
    if (!this.canRestart || !this.compatible()) return false;
    this.attempts=0;
    if (!this.child) {
      this.start();
      return true;
    }
    this.phase='draining';
    this.replacing=true;
    this.record('正在等待已接收的任务完成。');
    this.failRequests();
    this.requestStop(this.child,true);
    return true;
  }

  private requestStop(child:ChildProcess,drain:boolean) {
    this.expire(child,workerLimit(drain)+shutdownBudget.margin);
    try {
      const stop:ControlMessage={type:'stop',drain};
      if (child.connected) child.send(stop,err=>{ if (err) forceKill(child); });
    } catch { forceKill(child); }
  }

  stop(drain=false) {
    if (this.closed) {
      if (!drain && this.child) this.requestStop(this.child,false);
      return this.closed;
    }
    this.phase='stopping';
    this.#onebot.update();
    clearTimeout(this.wake);
    this.failRequests();
    const child=this.child;
    this.closed=new Promise<void>((resolve,reject)=>{
      if (!child) return resolve();
      child.once('close',(code,signal)=>{
        if(code===0 && !signal)resolve();
        else reject(new Error('Worker did not close cleanly.'));
      });
      this.requestStop(child,drain);
    });
    return this.closed;
  }

  request(query:Query) {
    const child=this.child;
    if (!this.ready || !child?.connected || this.pending.size>=maxPending)
      return Promise.reject<Result>(new Unavailable());
    const id=++this.nextId;
    this.#onebot.requested(id,query);
    return new Promise<Result>((resolve,reject)=>{
      const fail=()=>{
        const call=this.pending.get(id);
        if (!call) return;
        this.pending.delete(id);
        clearTimeout(call.timer);
        reject(new Unavailable());
      };
      const timeout=query.kind!=='post' ? 9000 : query.action==='bridge-settings' ? bridgeMutationTimeoutMs : mutationTimeoutMs;
      const timer=setTimeout(fail,timeout);
      this.pending.set(id,{resolve,reject,timer});
      const message:ControlMessage={type:'request',id,query};
      try { child.send(message,err=>{ if (err) fail(); }); }
      catch { fail(); }
    });
  }

  // Hand off the connected TCP socket, not the listening port. Authentication
  // and the WebSocket handshake stay with the same OneBot session.
  upgrade(socket:Socket,headers:IncomingHttpHeaders,head:Buffer) {
    if (!this.ready || !this.child?.connected) return false;
    const message:ControlMessage={type:'upgrade',headers,head};
    socket.pause();
    try {
      this.child.send(message,socket,err=>{ if (err) socket.destroy(); });
      return true;
    } catch {
      socket.destroy();
      return false;
    }
  }
}
