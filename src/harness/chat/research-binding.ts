import { randomUUID } from 'node:crypto';
import type { HarnessPorts } from '../ports.js';
import { toolModel, permitted, type ToolPolicy } from '../tool-policy.js';

// The actual room is still used for access checks, reports and delivery.
// A private session scope belongs only to the selected research tools.
export function pinResearch(ports:Pick<HarnessPorts,'bindResearch'|'models'>,
    policy:ToolPolicy,group:string,direct:boolean,active:()=>boolean) {
  const provider=policy.providers.web_research;
  const reuse=policy.reuse.web_research!==false;
  const bound=ports.bindResearch?.(reuse ? group : randomUUID(),direct);
  const switched=()=>(!direct && provider!==policy.providers.web_research) ||
    (reuse && policy.reuse.web_research===false) || bound?.valid()===false;
  const valid=()=>active() && permitted(policy,group,'web_research',toolModel(ports.models)) && !switched();
  return {switched,valid,binding:bound && {tools:bound.tools,valid}};
}
