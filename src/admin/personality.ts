import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {loadConfig,readPersonality} from '../harness/config.js';
import type {Message} from '../harness/contracts.js';
import type {PersonalityPermit} from '../harness/commands.js';
import type {ModelRouter} from '../harness/models.js';
import {memberKey,idFor} from './members.js';
import {atomicText} from '../shared/storage.js';
import {recognitionScope} from '../harness/recognition.js';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const permissions=z.strictObject({
  accounts:z.array(z.strictObject({
    grant:z.uuid(),source:z.string().regex(/^(qq|ob11):\d+:(account|(?:group|friend):[A-Za-z0-9_-]+)$/),
    key:digest,
  })).max(64),
  handled:z.array(digest).max(128),
});
const botOf=(source:string)=>source.split(':').slice(0,2).join(':');
export type PersonalityRuntime={configFile:string;canRestart:()=>boolean;restart:()=>void};

export class PersonalityUpdates {
  private data:z.infer<typeof permissions>={accounts:[],handled:[]};
  private warning='';
  private busy=false;
  private committed=false;

  constructor(private readonly file:string,private readonly models:Pick<ModelRouter,'editPersonality'>,
      private readonly runtime:PersonalityRuntime) {
    try {
      if(existsSync(file))this.data=permissions.parse(JSON.parse(readFileSync(file,'utf8')));
      else this.save(this.data);
    } catch {
      this.warning='人格更新权限文件无法读取，已禁用更新。';
    }
  }

  private save(raw:unknown) {
    if(this.warning)throw new Error('Access settings unavailable');
    const data=permissions.parse(raw);
    atomicText(this.file,JSON.stringify(data,null,2)+'\n');
    this.data=data;
  }

  snapshot(){
    return {warning:this.warning,available:this.runtime.canRestart(),
      accounts:this.data.accounts.map(({grant,source,key})=>({
        grant,bot:botOf(source),id:idFor(key),scope:source.endsWith(':account')?undefined:recognitionScope(source),
      }))};
  }

  grant(source:string,key:string){
    if(this.data.accounts.some(a=>a.source===source && a.key===key))return;
    this.save({...this.data,accounts:[...this.data.accounts,{grant:randomUUID(),source,key}]});
  }

  revoke(grant:string) {
    this.save({...this.data,accounts:this.data.accounts.filter(a=>a.grant!==grant)});
  }

  // The console can authorize a previously observed QQ member without raw
  // OpenIDs. Compare the sender under that original scope, on this bot only.
  permit(message:Message):PersonalityPermit|undefined {
    const bot=botOf(message.groupId);
    const account=this.data.accounts.find(a=>botOf(a.source)===bot && memberKey(a.source,message.userId)===a.key);
    const event=createHash('sha256').update(JSON.stringify([message.groupId,message.id])).digest('hex');
    if(!account || this.committed || this.warning || this.data.handled.includes(event))return;
    const valid=()=>this.data.accounts.some(a=>a.grant===account.grant);
    return {valid,apply:async(request,signal)=>{
      if(!valid() || this.data.handled.includes(event))return {text:'本次更新已失效。'};
      if(this.busy || this.committed)return {text:'已有一条人设更新在处理，稍后再试吧。'};
      if(!this.runtime.canRestart())return {text:'当前服务无法自动重启，未修改人设。'};
      this.busy=true;
      try {
        const {configFile}=this.runtime;
        const before=readPersonality(configFile);
        if(!before.path || !before.cardPath)return {text:'请先在本机配置人设 Markdown 文件。'};
        const result=await this.models.editPersonality(before.card,request,signal);
        signal.throwIfAborted();
        if(!valid() || !this.runtime.canRestart())return {text:'更新已取消，原人设已保留。'};
        if(!result)return {text:'没看明白具体要改哪部分，原人设已保留。'};
        if(isDeepStrictEqual(result.card,before.card))return {text:'人设没有变化，无需重启。'};
        const latest=readPersonality(configFile);
        if(latest.path!==before.path || latest.raw!==before.raw || latest.source!==before.source ||
            latest.cardPath!==before.cardPath)return {text:'本机人设已变化，请重新提交修改。'};
        loadConfig(configFile);
        // A replay after exec must never apply an append twice.
        this.save({...this.data,handled:[...this.data.handled,event].slice(-128)});
        // Stage the next body under an inactive name. A single atomic rename of
        // the manifest publishes the Markdown while preserving local quiet rules.
        const dir=dirname(before.cardPath);
        const ref=basename(before.path)==='persona.local.md'?'persona.next.local.md':'persona.local.md';
        const next={ref,participation:result.card.participation};
        atomicText(join(dir,ref),result.card.persona+'\n');
        atomicText(join(dir,'persona.previous.local.json'),before.raw);
        atomicText(before.cardPath,JSON.stringify(next,null,2)+'\n');
        this.committed=true;
        return {text:result.mode==='replace'?'已替换完整人设，正在重启。':'已更新指定的人设内容，正在重启。',
          restart:this.runtime.restart};
      } finally { this.busy=false; }
    }};
  }
}
