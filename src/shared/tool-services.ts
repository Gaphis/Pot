// Tool implementations receive bounded values or single-purpose handles.
// The caller owns authorization, storage, tool selection and delivery.
export type Transcript={lines:string[];partial:boolean};
export type TimelineRow={time:string;text:string};
export interface ToolServices {
  group_activity:(id:string,activity:import('./group-activity.js').ActivitySnapshot)=>string;
  forward_read:(load:(signal:AbortSignal)=>Promise<unknown>,signal:AbortSignal)=>Promise<Transcript>;
  group_recap:(rows:readonly TimelineRow[],limit:number)=>readonly number[];
  verify_public:(proposal:string,evidence:string)=>string;
  page_watch:(page:{title:string;content:string})=>string;
}

export type ServiceBindings={
  [K in keyof ToolServices]?:{run:ToolServices[K];default?:boolean};
};

export class ForwardSource {
  readonly #fetch:(signal:AbortSignal)=>Promise<unknown>;
  readonly #scope:string;
  constructor(room:string,author:string,id:string,fetch:(signal:AbortSignal)=>Promise<unknown>) {
    this.#scope=JSON.stringify([room,author,id]);
    this.#fetch=fetch;
  }
  read(room:string,author:string,id:string,signal:AbortSignal) {
    signal.throwIfAborted();
    if (JSON.stringify([room,author,id])!==this.#scope) throw Error('Invalid forward source.');
    return this.#fetch(signal);
  }
  toJSON() {return undefined;}
}
