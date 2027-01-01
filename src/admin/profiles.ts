import { ProfileTargets, type ResolveMember } from './profile-targets.js';
import { readsProfile, type ProfileReadPlan } from '../harness/profile-read.js';
import type { Config,Message } from '../harness/contracts.js';
import type { Harness } from '../harness/harness.js';
import type { ModelRouter } from '../harness/models.js';
import { applyProfile } from '../harness/profile.js';
import type { QQSender } from '../plugin/qq/gateway.js';
import { BridgeError } from '../shared/errors.js';
import { idFor,memberKey } from './members.js';
import { originFor,withOrigin } from '../harness/turn.js';
import { sourceKey } from '../shared/storage.js';
import { GroupProfiles,type Work } from './profile-store.js';

function profileRequest(text:string,targets?:readonly string[]) {
  if (targets?.length===1) text=text.replace('〔@群成员〕','');
  return text.replace(/<@!?[a-zA-Z0-9_-]+>/g,'').replace(/\s+/gu,'')
    .replace(/[。！!]+$/u,'').replace(/^(?:请|麻烦|帮我|帮忙)+/u,'');
}
const refreshCommand=/^\/?(?:(?:刷新|更新|重建|重新生成)(?:一下)?(?:我的?|自己的?)?(?:成员|个人)?画像|画像(?:刷新|更新)|profile(?:refresh)?)$/iu;
export function isProfileCommand(text:string,targets?:readonly string[]) {
  const request=profileRequest(text,targets);
  // Reserve management requests, never unrelated sentences about portraits.
  return refreshCommand.test(request) ||
    /^\/?(?:(?:刷新|更新|重建|重新生成|生成|修改|纠正|删除|清除)(?:一下)?(?:我的?|自己的?)?(?:成员|个人)?(?:画像|个人档案)|画像(?:重建|删除|纠正))$/u.test(request) ||
    /^(?:记住|记一下|忘掉|忘记)(?:我的?)?(?:个人档案|画像)|^忘记我$/u.test(request);
}
export function refreshTarget(m:Message,sender?:QQSender) {
  if(!/^(?:qq:[^:]+|ob11:\d+):group:/.test(m.groupId) || (sender?.role!=='admin' && sender?.role!=='owner') ||
    m.embedded?.length || m.clipped || sender.refs?.parent || sender.ambiguousTarget || m.replyToId || m.unresolvedQuote)return;
  const clean=profileRequest(m.text,sender.targets);
  const targets=sender.targets??[];
  if(targets.length>1 || /<@all>|@/i.test(clean))return;
  if(!refreshCommand.test(clean))return;
  if(targets.length===1)return /我|自己/u.test(clean)?undefined:targets[0];
  return m.userId;
}

interface Dependencies {
  host:()=>Harness|undefined;
  groups:()=>string[];
  canRead?:(group:string)=>boolean;
  resolveMember?:ResolveMember;
  report:(text:string)=>void;
  changed:()=>void;
}

export class ProfileManager {
  private readonly targets=new ProfileTargets();
  private readonly stores=new Map<string,GroupProfiles>();
  private readonly roleSeen=new Map<string,string>();
  private scheduled?:{id:string;group:string;key:string;host:Harness};
  private timer?:NodeJS.Timeout;
  private paused=false;
  private error='';
  private readonly lastRun=new Map<string,number>();

  constructor(private readonly root:string,private readonly config:Config['profileRefresh'],
    private readonly models:Pick<ModelRouter,'ready'|'roleReady'|'refreshProfile'> & {readonly memoryRetryAt?:number}, private readonly hooks:Dependencies) {}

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

  pause() {
    this.paused=true;
    clearInterval(this.timer);
    this.timer=undefined;
  }

  sync() {
    if(this.paused)return;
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
    this.targets.clear();
  }

  private warn(){
    this.error='画像存储异常，已跳过本次处理，请检查本地文件。';
    this.hooks.changed();
  }

  snapshot() {
    const {hours,recentDays,mentionDailyRequests}=this.config;
    const ready=this.models.ready && this.models.roleReady('memory');
    const corrupt=[...this.stores.values()].reduce((sum,store)=>sum+store.corruptCount,0);
    const warning=this.error || (corrupt ? '有 '+corrupt+' 条成员画像记录损坏，已隔离并保留原始记录。' :
      ready ? '' : '画像模型未就绪。');
    return {hours,recentDays,mentionDailyRequests,warning};
  }
  list(group:string) {
    try{return this.store(group)?.list().map(row=>({...row,running:this.running(group,row.key)}))??[];}
    catch{this.warn();return [];}
  }

  // Caller has already checked conversation read permission and event deduplication.
  accept(m:Message,sender?:QQSender,now=Date.now()) {
    const command=isProfileCommand(m.text,sender?.targets);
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
        const key=memberKey(m.groupId,target);
        const source=sourceKey(m.groupId,m.id);
        // Only a verified group command with a real mention is rate limited.
        // A model hint from an ordinary @ conversation never enters this path.
        const added=m.mentionedBot || sender?.targets?.length
          ? store.requestMention(key,now,actor,source,this.config.mentionDailyRequests)
          : store.request(key,'admin',now,actor,source);
        if(added==='limited')this.hooks.report('群内 @ 刷新已达该发起人今日上限，其他画像更新照常执行。');
        else if(added==='duplicate')this.hooks.report('本次画像刷新已受理，无需重复申请。');
        else if(added){
          this.hooks.report('管理员已请求刷新本会话成员画像。');
          this.kick();
        }else this.hooks.report('目标暂无待处理的画像增量。');
        return true;
      }
      this.targets.observe(m,sender);
      if (!readsProfile(m.text)) store.append(m,sender?.role,now);
    } catch{this.warn();}
    return command;
  }

  suggest(m:Message,now=Date.now()) {
    // Gate/Main select potential feedback. Publication still requires cited speaker evidence.
    if(m.isSelf||m.clipped||isProfileCommand(m.text)||readsProfile(m.text)||m.embedded?.length||!m.text.trim())return;
    try {if(this.store(m.groupId)?.hint(m,now))this.kick();}
    catch {this.warn();}
  }
  available(group:string,user:string) {
    try {return this.store(group)?.available(user) ?? false;}catch {this.warn();return false;}
  }
  topics(group:string,user:string,sources?:Map<string,readonly string[]>) {
    try {return this.store(group)?.topics(user,sources);}catch {this.warn();return;}
  }
  async get(group:string,user:string,level:0|1|2,query='',recentRefs:string[]=[],identify=true) {
    try {return this.store(group)?.read(user,level,query,recentRefs,identify);}catch {this.warn();return;}
  }
  lookup(group:string,user:string,topic:string) {
    try {return this.store(group)?.lookup(user,topic);}catch {this.warn();return;}
  }
  hasMention(messages:readonly Message[]) {
    return this.targets.hasMention(messages);
  }

  // The caller already occupies this room's background slot. Run the same
  // validated slices here instead of queueing a job behind our own reply.
  prepareRead(messages:readonly Message[],target:string):ProfileReadPlan {
    const last=messages.at(-1)!;
    const group=last.groupId;
    const selected=this.targets.select(messages,target,this.hooks.resolveMember);
    if ('status' in selected) return async()=>selected;
    const {key,mentioned}=selected;
    const actor=memberKey(group,last.userId);
    const host=this.hooks.host();
    let store:GroupProfiles|undefined, initial;
    try {
      store=this.store(group);
      initial=store?.progress(key);
    } catch {
      this.warn();
      return async()=>({status:'unavailable'});
    }
    if (!host || !store) return async()=>({status:'unavailable'});
    if (!initial) return async()=>({status:'empty'});
    const through=initial.seq;
    return async(signal,allowed,sessionScope)=>{
      const valid=()=>!signal.aborted && allowed() && this.hooks.host()===host &&
        this.active(group) && this.stores.get(group)===store;
      let charged=false;
      try {
        for (;;) {
          if (!valid()) throw new BridgeError('PROFILE_STALE','Profile access revoked.');
          const current=store.progress(key);
          if (!current) return {status:'empty'};
          // A queued refresh may already have published a newer revision.
          if (current.done>=through) break;
          const work=store.prepare(key,Date.now(),through);
          if (!work) return {status:'unavailable'};
          if (work.input && mentioned && !charged) {
            if (!this.models.ready || !this.models.roleReady('memory')) return {status:'unavailable'};
            const receipt=store.claimRead(Date.now(),actor,sourceKey(group,last.id),this.config.mentionDailyRequests);
            if (receipt!==true) return {status:receipt==='limited'?'limited':'unavailable'};
            charged=true;
          }
          const outcome=await this.refreshSlice(group,store,work,signal,valid,sessionScope);
          signal.throwIfAborted();
          if (outcome==='stale') return {status:'unavailable'};
        }
        const snapshot=store.guidance(key);
        if (!snapshot || !Object.keys(snapshot.guidance).length) return {status:'empty'};
        return {
          status:initial.done<through?'updated':'current',subject:actor===key?'self':'member',
          guidance:snapshot.guidance,isCurrent:()=>valid() && snapshot.isCurrent(),
        };
      } catch (error) {
        signal.throwIfAborted();
        if (!valid()) throw error;
        this.hooks.report('本次画像重读未完成，未将旧版作为更新结果。');
        return {status:'unavailable'};
      } finally { this.hooks.changed(); }
    };
  }

  private async refreshSlice(group:string,store:GroupProfiles,work:Work,signal:AbortSignal,valid:()=>boolean,sessionScope?:string,admitted=()=>true) {
    const {actor,key}=work;
    const trusted=()=>!actor || !this.roleSeen.has(actor) || ['owner','admin'].includes(this.roleSeen.get(actor)!);
    if (!valid() || !trusted()) return 'stale';
    let raw:string|undefined;
    if (work.input) {
      if (!this.models.ready || !this.models.roleReady('memory')) return 'stale';
      raw=await this.models.refreshProfile(work.input,signal,sessionScope??store.scope,{
        member:key,
        beforeAttempt:()=>{
          if (!valid() || !trusted()) throw new BridgeError('PROFILE_STALE','Profile request no longer active.');
          if (!admitted() || !this.models.ready || !this.models.roleReady('memory'))
            throw new BridgeError('DISABLED','Profile model unavailable.');
        },
        validate:text=>applyProfile(work.draft.profile,work.events,text),
      });
    }
    if (!valid() || !trusted()) return 'stale';
    const outcome=store.commit(work,raw,Date.now());
    if (outcome!=='stale') {
      this.lastRun.set(group,Date.now());
      this.error='';
      if(outcome==='published') this.hooks.report('画像已更新 · '+store.scope+' · 成员 '+key.slice(0,8));
    }
    return outcome;
  }

  private running(group:string,key:string) {
    return this.scheduled?.group===group && this.scheduled.key===key;
  }
  detail(group:string,key:string) {
    const data=this.store(group)?.detail(key);
    return data && {...data,running:this.running(group,key)};
  }
  localOnly(group:string,key:string) {
    return this.store(group)?.localOnly(key) ?? false;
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
  withdraw(group:string,messageId:string) {
    this.withdrawSources(group,[sourceKey(group,messageId)]);
  }

  withdrawSources(group:string,sources:readonly string[]) {
    this.targets.withdrawSources(sources);
    try {
      const changed=this.store(group)?.withdrawSources(sources);
      const task=this.scheduled;
      if (task?.group===group && changed?.includes(task.key)) task.host.background.cancel(task.id);
      if (changed?.length) this.hooks.changed();
    } catch {this.warn();return false;}
  }

  private kick(){setImmediate(()=>this.tick()).unref();}
  tick(now=Date.now()) {
    if(this.paused)return;
    const host=this.hooks.host();
    // The background scheduler already serializes work in a conversation.
    // Foreground chat, including activity in other groups, need not be idle.
    if(!host||this.scheduled)return;
    try{
      const modelReady=()=>this.models.ready && this.models.roleReady('memory') &&
        (this.models.memoryRetryAt??0)<=Date.now();
      const allowModel=modelReady();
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
          work=store.prepare(key,Date.now());
          if(!work)return 'skipped';
          // A local-only batch may have gained text while waiting, or
          // another role may have hit 429 after we selected this member.
          if (work.input && !modelReady()) return 'skipped';
          const origin=originFor(group,'memory',[idFor(work.actor??key)]);
          const outcome=await withOrigin(origin,()=>this.refreshSlice(group,store,work!,signal,valid,undefined,modelReady));
          if(outcome==='stale')return 'skipped';
          more=true;
          return 'proposed';
        }catch(err){
          // Preserve the pending request for the next tick during bridge recovery.
          if(err instanceof BridgeError && ['PROFILE_STALE','DISABLED','BRIDGE_EXIT'].includes(err.code))return 'skipped';
          // A temporary model outage is not a bad member proposal. Keep
          // the frozen increment queued and honor the provider's cooldown.
          const temporary=err instanceof BridgeError && (err.transport?.retryable ||
            ['BUSY','RATE_LIMITED','AUTH_FAILED','NO_KEY','INSUFFICIENT_BALANCE'].includes(err.code));
          const delay=temporary ? Math.max(60_000,err.transport?.retryAfterMs ?? 0) : undefined;
          if(valid())store.fail(key,Date.now(),err instanceof BridgeError ? err.code:'PROFILE_ERROR',work,delay);
          throw err;
        }finally{
          if(this.scheduled?.id===id && this.scheduled.host===host)this.scheduled=undefined;
          this.hooks.changed();
          if(more)this.kick();
        }
      },{memoryCheckAtCall:true});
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
