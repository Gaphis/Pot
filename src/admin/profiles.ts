import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import type { Config,Message } from '../harness/contracts.js';
import type { Harness } from '../harness/harness.js';
import type { ModelRouter } from '../harness/models.js';
import { applyProfile } from '../harness/profile.js';
import type { QQSender } from '../plugin/qq/gateway.js';
import { BridgeError } from '../bridge/protocol.js';
import { memberKey } from './members.js';
import { atomicText,GroupProfiles,sourceKey,type Work } from './profile-store.js';

const dayFormat=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
export function isProfileCommand(text:string) {
  return /(?:刷新|更新|重建|重新生成|修改|纠正|删除|清除|查看|生成).{0,20}(?:画像|个人档案)|画像.{0,10}(?:刷新|更新|重建|删除|纠正)|^(?:请|麻烦|帮我|请帮我)?(?:记住|记一下|忘掉|忘记我)|^\/?profile\b/iu.test(text.replace(/<@!?[a-zA-Z0-9_-]+>/g,' ').trim());
}
export function refreshTarget(m:Message,sender?:QQSender) {
  if(!/^qq:[^:]+:group:/.test(m.groupId) || (sender?.role!=='admin' && sender?.role!=='owner') ||
    m.embedded?.length || m.clipped || sender.refs?.parent || sender.ambiguousTarget || m.replyToId || m.unresolvedQuote)return;
  const clean=m.text.replace(/<@!?[a-zA-Z0-9_-]+>/g,' ').replace(/\s/g,'').replace(/[。！!]$/,'');
  const targets=sender.targets??[];
  if(targets.length>1 || /<@all>|@/i.test(clean))return;
  if(!/^(?:请|帮我|请帮我)?\/?(?:(?:刷新|更新|重建|重新生成)(?:一下)?(?:我的?)?(?:成员|个人)?画像|画像(?:刷新|更新)|profile(?:refresh)?)$/i.test(clean))return;
  if(targets.length===1)return /我的?画像/.test(clean)?undefined:targets[0];
  return m.userId;
}

interface Dependencies {
  host:()=>Harness|undefined;
  groups:()=>string[];
  canRead?:(group:string)=>boolean;
  report:(text:string)=>void;
  changed:()=>void;
}

export class ProfileManager {
  private readonly stores=new Map<string,GroupProfiles>();
  private readonly roleSeen=new Map<string,string>();
  private readonly quotaFile:string;
  private scheduled?:{id:string;group:string;key:string;host:Harness};
  private timer?:NodeJS.Timeout;
  private error='';
  private readonly lastRun=new Map<string,number>();

  constructor(private readonly root:string,private readonly config:Config['profileRefresh'],
    private readonly models:Pick<ModelRouter,'ready'|'roleReady'|'refreshProfile'>, private readonly hooks:Dependencies) {
    this.quotaFile=join(root,'quota.json');
  }

  private active(group:string) { return this.hooks.canRead?.(group) ?? this.hooks.groups().includes(group); }
  private store(group:string) {
    if(!this.active(group))return;
    let store=this.stores.get(group);
    if(!store){
      store=new GroupProfiles(this.root,group,this.config.hours,this.config.retentionDays,this.config.recentDays);
      this.stores.set(group,store);
    }
    return store;
  }

  sync() {
    const groups=this.hooks.groups();
    for(const [group,store] of this.stores)if(!groups.includes(group)){
      if(this.scheduled?.group===group)this.scheduled.host.background.cancel(this.scheduled.id);
      store.close();
      this.stores.delete(group);
    }
    if(!groups.length){clearInterval(this.timer);this.timer=undefined;return;}
    for(const group of groups) {
      try{this.store(group);}catch{this.warn();}
    }
    if(!this.timer){
      this.timer=setInterval(()=>this.tick(),15000);
      this.timer.unref();
    }
  }

  stop() {
    clearInterval(this.timer);this.timer=undefined;
    if(this.scheduled)this.scheduled.host.background.cancel(this.scheduled.id);
    this.scheduled=undefined;
    for(const store of this.stores.values())store.close();
    this.stores.clear();
    this.roleSeen.clear();
  }

  private warn(){
    this.error='画像存储异常，已跳过本次处理，请检查本地文件。';
    this.hooks.changed();
  }

  private quota(now:number) {
    const day=dayFormat.format(now);
    if(existsSync(this.quotaFile)){
      const data=JSON.parse(readFileSync(this.quotaFile,'utf8'));
      if(!Number.isSafeInteger(data.calls)||data.calls<0||typeof data.day!=='string')throw Error('Invalid quota');
      if(data.day===day)return {day,calls:data.calls as number};
    }
    return {day,calls:0};
  }

  snapshot() {
    let calls=0;
    const {hours,recentDays,dailyCalls:limit}=this.config;
    let warning=this.error;
    try {
      calls=this.quota(Date.now()).calls;
      if(!limit)warning='画像模型调用已停用。';
      else if(calls>=limit)warning='今日画像调用额度已用完，北京时间零点恢复。';
      else if(!this.models.ready||!this.models.roleReady('memory'))warning='画像模型未就绪。';
    } catch { warning='画像用量账本不可用，已暂停刷新。'; }
    return {hours,recentDays,calls,limit,warning};
  }
  list(group:string) {
    try{return this.store(group)?.list().map(row=>({...row,running:this.running(group,row.key)}))??[];}
    catch{this.warn();return [];}
  }

  // Caller has already checked conversation read permission and event deduplication.
  accept(m:Message,sender?:QQSender,now=Date.now()) {
    const command=isProfileCommand(m.text);
    try {
      const store=this.store(m.groupId);
      if(!store)return command;
      const actor=memberKey(m.groupId,m.userId);
      if(sender?.role){
        this.roleSeen.set(actor,sender.role);
        store.observeRole(m.userId,sender.role);
      }
      if(command){
        const target=refreshTarget(m,sender);
        if(!target){this.hooks.report('未受理画像命令。需本群管理员或群主发送明确命令并指定唯一目标。');return true;}
        const added=store.request(memberKey(m.groupId,target),'admin',now,actor,sourceKey(m.groupId,m.id));
        this.hooks.report(added?'管理员已请求刷新本会话成员画像。':'目标暂无待处理的画像增量。');
        if(added)this.kick();
        return true;
      }
      store.append(m,sender?.role,now);
    } catch{this.warn();}
    return command;
  }

  suggest(m:Message,now=Date.now()) {
    // Gate/Main select potential feedback. Publication still requires cited speaker evidence.
    if(m.isSelf||m.clipped||isProfileCommand(m.text)||m.embedded?.length||!m.text.trim())return;
    try {this.store(m.groupId)?.hint(m,now+this.config.mergeSeconds*1000,this.config.cooldownMinutes*60000);}
    catch {this.warn();}
  }
  topics(group:string,user:string) {
    try {return this.store(group)?.topics(user);}catch {this.warn();return;}
  }
  async get(group:string,user:string,level:0|1|2,query='',recentRefs:string[]=[]) {
    try {return this.store(group)?.read(user,level,query,recentRefs);}catch {this.warn();return;}
  }
  private running(group:string,key:string) {
    return this.scheduled?.group===group && this.scheduled.key===key;
  }
  detail(group:string,key:string) {
    const data=this.store(group)?.detail(key);
    return data && {...data,running:this.running(group,key)};
  }
  manual(group:string,key:string,now=Date.now()) {
    const accepted=this.store(group)?.request(key,'manual',now);
    if(accepted)this.kick();
    return !!accepted;
  }
  edit(group:string,key:string,revision:number,ref?:string,text?:string) {
    const store=this.store(group);
    if(!store)return false;
    const ok=ref ? store.revise(key,revision,ref,text) : store.remove(key,revision);
    if(ok && this.scheduled?.group===group && this.scheduled.key===key)this.scheduled.host.background.cancel(this.scheduled.id);
    return ok;
  }
  withdraw(group:string,messageId:string) {try{this.store(group)?.withdraw(messageId);}catch{this.warn();}}

  private kick(){setImmediate(()=>this.tick()).unref();}
  tick(now=Date.now()) {
    const host=this.hooks.host();
    // The background scheduler already serializes work in a conversation.
    // Foreground chat, including activity in other groups, need not be idle.
    if(!host||this.scheduled)return;
    try{
      const allowModel=this.models.ready && this.models.roleReady('memory') &&
        this.quota(Date.now()).calls<this.config.dailyCalls;
      const candidates=this.hooks.groups().flatMap(group=>{
        const store=this.store(group);
        const due=store?.due(now,allowModel);
        return store&&due ? [{store,group,...due}] : [];
      }).sort((a,b)=>a.priority-b.priority ||
        (this.lastRun.get(a.group)??0)-(this.lastRun.get(b.group)??0) || a.time-b.time);
      const choice=candidates[0];
      if(!choice)return;
      const {store,group,key}=choice;
      const {id,done}=host.background.schedule('memory',group,[],async signal=>{
        let work:Work|undefined;
        const valid=()=>!signal.aborted && this.hooks.host()===host && this.active(group) && this.stores.get(group)===store;
        let more=false;
        try {
          if(!valid())return 'skipped';
          work=store.prepare(key,now);
          if(!work)return 'skipped';
          const actor=work.actor;
          const trusted=()=>!actor || !this.roleSeen.has(actor) || ['owner','admin'].includes(this.roleSeen.get(actor)!);
          if(!trusted())return 'skipped';
          let raw:string|undefined;
          if(work.input){
            if(!allowModel)return 'skipped';
            const batch=work;
            raw=await this.models.refreshProfile(work.input,signal,store.scope,{
              member:key,
              beforeAttempt:()=>{
                if(!valid()||!trusted()) throw new BridgeError('PROFILE_STALE','Profile request no longer active.');
                const q=this.quota(Date.now());
                if(q.calls>=this.config.dailyCalls) throw new BridgeError('PROFILE_LIMIT','Profile quota exhausted.');
                mkdirSync(this.root,{recursive:true,mode:0o700});
                atomicText(this.quotaFile,JSON.stringify({day:q.day,calls:q.calls+1}));
              },
              // Pure check against the frozen batch. Only commit() writes the result.
              validate:text=>applyProfile(batch.draft.profile,batch.events,text),
            });
          }
          if(!valid()||!trusted())return 'skipped';
          const outcome=store.commit(work,raw,Date.now(),this.config.cooldownMinutes*60000);
          if(outcome==='stale')return 'skipped';
          this.lastRun.set(group,Date.now());
          this.error='';
          if(outcome==='published')this.hooks.report('画像已更新 · '+store.scope+' · 成员 '+key.slice(0,8));
          more=true;
          return 'proposed';
        }catch(err){
          if(err instanceof BridgeError && (err.code==='PROFILE_STALE'||err.code==='PROFILE_LIMIT'))return 'skipped';
          if(valid())store.fail(key,Date.now(),err instanceof BridgeError ? err.code:'PROFILE_ERROR',work);
          throw err;
        }finally{
          if(this.scheduled?.id===id && this.scheduled.host===host)this.scheduled=undefined;
          this.hooks.changed();
          if(more)this.kick();
        }
      });
      this.scheduled={group,key,host,id};
      void done.then(()=>{
        // A queued job can be cancelled before its callback is entered.
        if(this.scheduled?.id===id && this.scheduled.host===host){
          this.scheduled=undefined;
          this.hooks.changed();
        }
      });
      this.hooks.changed();
    }catch{this.warn();}
  }
}
