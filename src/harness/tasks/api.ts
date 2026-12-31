import type { ToolSpec } from '../../shared/tool-contract.js';

// The host chooses the configured type. Only the task worker receives
// concrete tool schemas and an invocation capability. No chat service or
// recipient identifier is passed to an external provider.
export type TaskTool={
  spec:ToolSpec;
  accepts:(args:Record<string,unknown>)=>boolean;
  invoke:(args:Record<string,unknown>,signal:AbortSignal,progress:()=>void)=>Promise<{
    data:unknown;isError?:boolean;
  }>;
};
export interface TaskConnection {
  readonly closed?:boolean;
  discover(signal:AbortSignal,options?:{reuseCatalog:boolean}):Promise<readonly TaskTool[]>;
  close():Promise<void>;
}
export interface TaskExecution {
  session:string;
  freshScope?:string;
  perform?:(mission:import('./tool-loop.js').Mission,ids:readonly string[],signal:AbortSignal,
    progress:import('../delegations.js').Progress,allowed:()=>boolean)=>Promise<string>;
}
export interface TaskSource {
  readonly serviceKey?:string;
  // Register cleanup before the handshake if opening allocates a resource.
  // A rejected cleanup may be called again and must not claim a false success.
  open(signal:AbortSignal,own?:(close:()=>Promise<void>)=>void):Promise<TaskConnection>;
}
export type TaskFactory=(options:unknown)=>TaskSource;

export interface TaskType {
  id:string;
  publicLookup?:boolean;
  description:string;
  provider:string;
  source:TaskSource;
  reuse:boolean;
  maxSteps:number;
  timeoutMs:number;
  idleMinutes:number;
}
export const taskKey=(id:string)=>'task.'+id;
