import { bridgeEnvironment } from '../../../shared/bridge-env.js';
import { piEnvironmentKeys } from './environment.js';
import { piEnvironment } from './network.js';
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const descriptor=z.strictObject({port:z.int().min(1).max(65535),ticket:z.uuid()});
const provider=z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const stage=z.enum(['start','select','prompt','browser','device','exchange','save']);
const result=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('pi-login'),provider,
    failure:z.strictObject({stage,code:z.string().regex(/^[A-Z0-9_]{1,48}$/)}).optional()}),
  z.strictObject({type:z.literal('pi-stage'),provider,stage:stage.optional()}),
]);

// Only the frame address, ticket and sanitized login diagnostics cross IPC.
export class PiSession {
  lastFailure?:{provider:string;stage:string;code:string;time:number};
  pending?:{provider:string;stage:string};
  private child?:ChildProcess;
  private ticket?:string;
  private readonly entry:string;
  constructor(private readonly environment:NodeJS.ProcessEnv){
    this.entry=environment.POT_PI_BRIDGE
      ? resolve(dirname(environment.POT_PI_BRIDGE),'auth-web.js')
      : fileURLToPath(new URL('../../../bridge/auth-web.js',import.meta.url));
  }

  get available(){return existsSync(this.entry);}

  async open(origin:string){
    if(!this.available)throw new Error('Missing Pi web bridge');
    await this.close();
    if(this.child)throw new Error('Pi session busy');
    const env=piEnvironment(bridgeEnvironment(this.environment,piEnvironmentKeys()));
    const child=this.child=fork(this.entry,[origin],{
      env,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],
    });
    child.once('close',()=>{
      if(this.child===child){this.child=undefined;this.ticket=undefined;this.pending=undefined;}
    });
    const info=await new Promise<z.infer<typeof descriptor>>((resolve,reject)=>{
      const fail=()=>reject(new Error('Pi web bridge not ready'));
      const timer=setTimeout(fail,15000);
      child.once('message',value=>{
        clearTimeout(timer);
        const result=descriptor.safeParse(value);
        if(result.success && this.child===child)resolve(result.data);
        else fail();
      });
      child.once('error',fail);
      child.once('close',()=>{clearTimeout(timer);fail();});
    }).catch(async err=>{
      if(this.child===child)await this.close();
      throw err;
    });
    this.ticket=info.ticket;
    child.on('message',value=>{
      const event=result.safeParse(value);
      if(!event.success || this.child!==child)return;
      if(event.data.type==='pi-stage'){
        this.pending=event.data.stage?{provider:event.data.provider,stage:event.data.stage}:undefined;
        return;
      }
      this.pending=undefined;
      const {provider,failure}=event.data;
      this.lastFailure=failure?{provider,...failure,time:Date.now()}:undefined;
    });
    return info;
  }

  async close(ticket?:string){
    const child=this.child;
    if(!child || (ticket && ticket!==this.ticket))return;
    this.ticket=undefined;
    await new Promise<void>(resolve=>{
      const timer=setTimeout(()=>child.kill('SIGKILL'),3000);
      child.once('close',()=>{clearTimeout(timer);resolve();});
      child.kill('SIGTERM');
    });
  }
}
