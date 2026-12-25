import type { Config,Message } from '../harness/contracts.js';
import type { Harness } from '../harness/harness.js';
import type { ModelRouter } from '../harness/models.js';
import { applyProfile } from '../harness/profile.js';
import type { QQSender } from '../plugin/qq/gateway.js';
import { BridgeError } from '../shared/errors.js';
import { memberKey } from './members.js';
import { sourceKey } from '../shared/storage.js';
import { GroupProfiles,type Work } from './profile-store.js';

export function isProfileCommand(text:string) {
  const clean=text.replace(/<@!?[a-zA-Z0-9_-]+>/g,' ').trim();
  if (/^\/?profile\b/iu.test(clean)) return true;
  if (/(?:刷新|更新|重建|重新生成|修改|纠正|删除|清除|查看|生成).{0,20}(?:画像|个人档案)|画像.{0,10}(?:刷新|更新|重建|删除|纠正)/u.test(clean)) return true;
  const request=clean.replace(/^(?:请帮我|请|麻烦|帮我)\s*/u,'');
  return /^(?:记住|记一下|忘掉|忘记)\s*(?:我的?)?(?:个人档案|画像)|^忘记我[。！!]*$/u.test(request);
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
  private scheduled?:{id:string;group:string;key:string;host:Harness};
  private timer?:NodeJS.Timeout;
  private paused=false;
  private error='';
  private readonly lastRun=new Map<string,number>();

  constructor(private readonly root:string,private readonly config:Config['profileRefresh'],
    private readonly models:Pick<ModelRouter,'ready'|'roleReady'|'refreshProfile'>, private readonly hooks:Dependencies) {}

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
  }

  private warn(){
    this.error='画像存储异常，已跳过本次处理，请检查本地文件。';
    this.hooks.changed();
  }

  snapshot() {
    const {hours,recentDays,mentionDailyRequests}=this.config;
    const ready=this.models.ready && this.models.roleReady('memory');
    return {hours,recentDays,mentionDailyRequests,warning:this.error || (ready ? '' : '画像模型未就绪。')};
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
      store.append(m,sender?.role,now);
    } catch{this.warn();}
    return command;
  }

  suggest(m:Message,now=Date.now()) {
    // Gate/Main select potential feedback. Publication still requires cited speaker evidence.
    if(m.isSelf||m.clipped||isProfileCommand(m.text)||m.embedded?.length||!m.text.trim())return;
    try {if(this.store(m.groupId)?.hint(m,now))this.kick();}
    catch {this.warn();}
  }
  available(group:string,user:string) {
    try {return this.store(group)?.available(user) ?? false;}catch {this.warn();return false;}
  }
  topics(group:string,user:string) {
    try {return this.store(group)?.topics(user);}catch {this.warn();return;}
  }
  async get(group:string,user:string,level:0|1|2,query='',recentRefs:string[]=[],identify=true) {
    try {return this.store(group)?.read(user,level,query,recentRefs,identify);}catch {this.warn();return;}
  }
  lookup(group:string,user:string,topic:string) {
    try {return this.store(group)?.lookup(user,topic);}catch {this.warn();return;}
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
    if(this.paused)return;
    const host=this.hooks.host();
    // The background scheduler already serializes work in a conversation.
    // Foreground chat, including activity in other groups, need not be idle.
    if(!host||this.scheduled)return;
    try{
      const modelReady=()=>this.models.ready && this.models.roleReady('memory');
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
          const actor=work.actor;
          const trusted=()=>!actor || !this.roleSeen.has(actor) || ['owner','admin'].includes(this.roleSeen.get(actor)!);
          if(!trusted())return 'skipped';
          let raw:string|undefined;
          if(work.input){
            if(!modelReady())return 'skipped';
            const batch=work;
            raw=await this.models.refreshProfile(work.input,signal,store.scope,{
              member:key,
              beforeAttempt:()=>{
                if(!valid()||!trusted()) throw new BridgeError('PROFILE_STALE','Profile request no longer active.');
                if(!modelReady()) throw new BridgeError('DISABLED','Profile model unavailable.');
              },
              // Pure check against the frozen batch. Only commit() writes the result.
              validate:text=>applyProfile(batch.draft.profile,batch.events,text),
            });
          }
          if(!valid()||!trusted())return 'skipped';
          const outcome=store.commit(work,raw,Date.now());
          if(outcome==='stale')return 'skipped';
          this.lastRun.set(group,Date.now());
          this.error='';
          if(outcome==='published')this.hooks.report('画像已更新 · '+store.scope+' · 成员 '+key.slice(0,8));
          more=true;
          return 'proposed';
        }catch(err){
          // Preserve the pending request for the next tick during bridge recovery.
          if(err instanceof BridgeError && ['PROFILE_STALE','DISABLED','BRIDGE_EXIT'].includes(err.code))return 'skipped';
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
