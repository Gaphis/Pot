import { spawn } from 'node:child_process';
import { BridgeError } from '../../shared/errors.js';
import { maxFrameBytes } from '../../shared/model-contract.js';
import { boundedJsonLines, BoundedJsonlWriter, leadingJsonId } from '../../shared/bounded-jsonl.js';
import { z } from 'zod';

export const handshakeSchema=z.object({
  protocolVersion:z.literal(1),
  capabilities:z.array(z.string()).optional(),
});
type BridgeInfo=z.infer<typeof handshakeSchema>;

export type Frame = {id:string|null; progress?:true; result?:Record<string,unknown>; error?:{code:string;message:string;usage?:unknown;transport?:unknown}};
type Pending = { resolve:(frame:Frame)=>void; reject:(error:BridgeError)=>void; progress?:()=>void };


export interface ProcessSpec {
  command:string;
  args:string[];
  env:NodeJS.ProcessEnv;
  cwd?:string;
}

// One reader per process. Request IDs and progress never cross generations.
export function jsonlTransport(spec:ProcessSpec) {
  const child = spawn(spec.command, spec.args, { stdio: ['pipe', 'pipe', 'inherit'], env:spec.env, cwd:spec.cwd, windowsHide:true });
  const input = new BoundedJsonlWriter(child.stdin,maxFrameBytes);
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const pending = new Map<string,Pending>();
  const worker = { child, input, pending, closed, started: Date.now(), draining: false,
    hello:undefined as Promise<BridgeInfo>|undefined };
  let noise = 0;
  const dispatch=async()=>{
    for await (const line of boundedJsonLines(child.stdout,maxFrameBytes)) {
      let frame: Frame | undefined;
      if(line.oversized)frame={id:leadingJsonId(line.prefix)??null,
        error:{code:'TOO_LARGE',message:'Response exceeds 4 MiB.'}};
      else try { frame = JSON.parse(line.line); } catch { /* A diagnostic can precede a valid response. */ }
      if (typeof frame?.id === 'string' && frame.id.startsWith('cancel-')) continue;
      if (frame?.id === null && frame.error?.code === 'TOO_LARGE' && pending.size === 1) {
        const [entry] = pending;
        if (entry) frame.id = entry[0];
      }
      const frameId=typeof frame?.id==='string' ? frame.id : undefined;
      const request = frameId ? pending.get(frameId) : undefined;
      if (!request || !frame) {
        if (pending.size && ++noise > 16) {
          for (const item of pending.values()) item.reject(new BridgeError('PROTOCOL_ERROR','Too many unexpected bridge frames.'));
          pending.clear();
          child.kill('SIGKILL');
        }
        continue;
      }
      noise = 0;
      if (frame.progress===true && !frame.result && !frame.error) {
        request.progress?.();
        continue;
      }
      pending.delete(frameId!);
      request.resolve(frame);
    }
  };
  void dispatch().catch(()=>child.kill('SIGKILL'));
  child.stdin.on('error', () => child.kill('SIGKILL'));
  child.stdout.once('end', () => {
    if (!child.stdin.writableEnded && child.exitCode === null) child.kill('SIGKILL');
  });
  return worker;
}
