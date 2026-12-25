import { lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { mainTools } from '../harness/main-tools.js';
import { maxRegisteredTools, toolPolicy, type ToolPolicy } from '../harness/tools.js';
import { toolName } from '../bridge/protocol.js';
import { hash, atomicText } from './profile-store.js';
import { InputError } from './transport/lifecycle.js';

const change=z.strictObject({
  version:z.string().length(64),
  group:z.string().length(64).optional(),
  outboundReview:z.boolean().optional(),
  disabled:z.array(toolName).max(maxRegisteredTools),
  providers:z.record(toolName,z.string().max(160)).optional(),
});
type Room={key:string;groupId:string};

export class ToolSettings {
  constructor(private readonly policy:ToolPolicy,private readonly file:string|undefined,
      private readonly rooms:()=>Room[],private readonly choices:()=>Record<string,string[]>,private readonly tools=mainTools) {}

  snapshot() {
    const {disabled,byGroup,providers}=this.policy;
    const choices=this.choices();
    return {
      outboundReview:!!this.policy.outboundReview,
      editable:!!this.file,version:hash(JSON.stringify(this.policy)),names:this.tools.names(),disabled,choices,
      providers:Object.fromEntries(Object.keys(choices).map(name=>[name,providers[name] ?? ''])),
      groups:Object.fromEntries(this.rooms().map(r=>[r.key,byGroup[r.groupId] ?? {}])),
    };
  }

  save(raw:unknown) {
    const data=change.parse(raw);
    const state=this.snapshot();
    if (!this.file || !lstatSync(this.file,{throwIfNoEntry:false})?.isFile())
      throw new InputError('当前没有可写的本机配置。');
    const disk=JSON.parse(readFileSync(this.file,'utf8'));
    if (data.version!==state.version || !isDeepStrictEqual(toolPolicy.parse(disk.tools),this.policy))
      throw new InputError('工具设置已变化，请重新载入。');
    if (data.disabled.some(name=>!state.names.includes(name))) throw new InputError('工具不存在。');
    const next=structuredClone(this.policy);
    const preserve=(old:string[]=[])=>[...new Set([...data.disabled,...old.filter(name=>!state.names.includes(name))])];
    if (data.group) {
      const room=this.rooms().find(r=>r.key===data.group);
      if (!room || data.providers || data.outboundReview!==undefined) throw new InputError('请选择有效会话。');
      const rule=next.byGroup[room.groupId] ?? {};
      next.byGroup[room.groupId]={...rule,deny:preserve(rule.deny)};
    } else {
      if (data.outboundReview!==undefined) next.outboundReview=data.outboundReview;
      next.disabled=preserve(next.disabled);
      for (const [name,id] of Object.entries(data.providers ?? {})) {
        if (id && id===next.providers[name]) continue;
        if (!Object.hasOwn(state.choices,name) || (id && !state.choices[name]!.includes(id)))
          throw new InputError('当前未配置该供应方。');
        if (id) next.providers[name]=id;
        else delete next.providers[name];
      }
    }
    atomicText(this.file,JSON.stringify({...disk,tools:next},null,2)+'\n');
    Object.assign(this.policy,next);
  }
}
