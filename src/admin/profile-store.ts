import { communicationGuide } from '../harness/profile-read.js';
import { ProfileSchedule } from './profile-schedule.js';
import { openDatabase } from '../harness/sqlite.js';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import type {Message} from '../harness/contracts.js';
import {factText,preferenceText,applyProfile,currentProfile,emptyProfile,emptyStats,profileInput,readProfile,lookupProfile,renderProfile,separateProfile,
  type Profile,type ProfileEvent,type Stats} from '../harness/profile.js';
import {idFor,memberKey} from './members.js';
import {isReplyPreference, preferenceLabel} from '../harness/reply-preferences.js';
import { redactCredentials } from '../shared/sensitive-text.js';
import {z} from 'zod';

import { atomicText, hash, sourceKey } from '../shared/storage.js';
export { atomicText, hash, sourceKey } from '../shared/storage.js';

interface Request { seq:number; time:number; actor?:string; source?:string }
interface Draft {
  hi:number; next:number; offset:number; profile:Profile; stats:Stats; lastSlice?:number;
}
type Reason='hint'|'manual'|'admin';
interface State {
  key:string; name:string; seq:number; done:number; revision:number; generation:string;
  role?:string; nextDue:number; success:number; retry:number; error?:string;
  profile:Profile; requests:Partial<Record<Reason,Request>>; draft?:Draft;
  from:number; to:number; stats:Stats; dirty?:boolean; gap?:boolean;
}

const count=z.int().nonnegative();
const statsState=z.looseObject({messages:count,original:count,forwardOnly:count,images:count,mentionsBot:count});
const evidenceState=z.looseObject({source:z.string().min(1),at:z.number().finite()});
const factState=z.looseObject({ref:z.string().min(1),kind:z.string().min(1),topic:z.string(),text:z.string(),
  evidence:z.array(evidenceState)});
const profileState=z.looseObject({facts:z.array(factState),summary:z.array(z.string()),serial:count});
const requestState=z.looseObject({seq:count,time:z.number().finite(),actor:z.string().optional(),source:z.string().optional()});
const requestsState=z.looseObject({hint:requestState.optional(),manual:requestState.optional(),admin:requestState.optional()});
const draftState=z.looseObject({hi:count,next:count,offset:count,profile:profileState,stats:statsState,
  lastSlice:z.number().finite().optional()});
const storedState=z.looseObject({
  key:z.string().regex(/^[a-f0-9]{64}$/),name:z.string(),seq:count,done:count,revision:count,
  generation:z.uuid(),role:z.string().optional(),nextDue:z.number().finite(),success:z.number().finite(),
  retry:z.number().finite(),error:z.string().optional(),profile:profileState,requests:requestsState,
  draft:draftState.optional(),from:count,to:count,stats:statsState,dirty:z.boolean().optional(),gap:z.boolean().optional(),
}).superRefine((value,ctx)=>{
  const invalid=value.done>value.seq || value.from>value.to || value.to>value.done ||
    [value.requests.hint,value.requests.manual,value.requests.admin]
      .some(request=>request && request.seq>value.seq) ||
    !!value.draft && (value.draft.hi<=value.done || value.draft.hi>value.seq ||
      value.draft.next<=value.done || value.draft.next>value.draft.hi);
  if(invalid)ctx.addIssue({code:'custom',message:'Invalid profile progress'});
});
export interface Work {
  key:string; epoch:string; revision:number; lo:number; draft:Draft;
  events:ProfileEvent[]; input?:string; actor?:string;
}
const dateLimit=86400000;
const shanghaiDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});

function independentRefresh(s:State,now:number) {
  return s.nextDue<=now || (s.requests.manual?.time??Infinity)<=now || (s.requests.hint?.time??Infinity)<=now;
}
const info=(s:State,scope:string)=>({name:s.name,member:idFor(s.key),scope,revision:s.revision,at:s.success,
  from:s.from,to:s.to,stats:s.stats});
function nextRefresh(s:State) {
  return Math.max(s.retry,Math.min(s.nextDue,...Object.values(s.requests).map(r=>r.time)));
}

// A local review hint only. Never grant or refuse any capability from a profile.
function botCandidate(profile:Profile) {
  return profile.facts.some(f=>!isReplyPreference(f) &&
    /(?:自称|自述|身份为|自己是|我是|本[机人]是|作为).{0,8}(?:机器人|自动回复程序|聊天助手|\bbot\b)|(?:机器|自动)回复(?:账号|程序|机器人)/iu.test(f.text) &&
    !/(?:不是|并非|否认|不再是)/u.test(f.text));
}
const display=(s:State)=>({key:s.key,id:idFor(s.key),name:s.name,revision:s.revision,
  ...(botCandidate(s.profile) && {botCandidate:true}),
  last:s.success,due:nextRefresh(s),pending:s.seq-s.done,requested:Object.keys(s.requests),gap:s.gap,error:s.error,
  cursor:s.done,draft:s.draft?.next,dirty:s.dirty});

// One file per canonical conversation. Raw chat IDs never become filenames or model selectors.
export class GroupProfiles {
  readonly scope:string;
  readonly folder:string;
  private readonly db:DatabaseSync;
  private readonly every:number;
  private readonly schedule:ProfileSchedule;
  private summaries?:ReturnType<typeof display>[];
  private lastCleanup=0;
  private readonly corrupted=new Set<string>();
  constructor(root:string, readonly group:string, hours:number, private readonly keepDays:number, private readonly recentDays=7) {
    const key=hash(group);
    this.scope=key.slice(0,12);
    const dir=join(root,'groups',key);
    this.folder=join(dir,'members');
    mkdirSync(this.folder,{recursive:true,mode:0o700});
    const file=join(dir,'state.sqlite');
    this.db=openDatabase(file,'NORMAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS members(key TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actors(key TEXT PRIMARY KEY, role TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mention_refreshes(source TEXT PRIMARY KEY, actor TEXT NOT NULL, day TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS mention_refresh_day ON mention_refreshes(day,actor);
      CREATE TABLE IF NOT EXISTS events(source TEXT PRIMARY KEY, member TEXT NOT NULL, seq INTEGER NOT NULL,
        created INTEGER NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL, image INTEGER NOT NULL,
        forwarded INTEGER NOT NULL, mentioned INTEGER NOT NULL, UNIQUE(member,seq));
      CREATE INDEX IF NOT EXISTS pending_event_age ON events(created) WHERE body<>'';
      CREATE TABLE IF NOT EXISTS revisions(member TEXT, revision INTEGER, snapshot TEXT NOT NULL,PRIMARY KEY(member,revision));`);
    this.every=hours*3600000;
    this.schedule=new ProfileSchedule(this.db);
    this.transaction(()=>{
      const now=Date.now();
      for(const s of this.all()) {
        // Old versions could park an autonomous hint behind a long cooldown.
        const delayed=s.requests.hint && s.requests.hint.time>now;
        if(delayed)s.requests.hint!.time=now;
        if(s.revision)this.writeMD(s,now,!delayed);
        else if(delayed)this.save(s);
        else this.index(s);
      }
    });
  }

  close(){this.db.close();}
  private transaction<T>(fn:()=>T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {const value=fn();this.db.exec('COMMIT');return value;}
    catch(err){this.db.exec('ROLLBACK');throw err;}
  }
  get corruptCount() { return this.corrupted.size; }
  private isolate(key:string) {
    this.corrupted.add(key);
    this.schedule.remove(key);
    this.summaries=undefined;
  }
  private decode(key:unknown,raw:unknown):State|undefined {
    try {
      const value=storedState.parse(JSON.parse(String(raw)));
      if(value.key!==key)throw new Error('Mismatched profile key');
      return value;
    } catch {
      if(typeof key==='string')this.isolate(key);
    }
  }
  private load(key:string):State|undefined {
    const row=this.db.prepare('SELECT key,state FROM members WHERE key=?').get(key);
    return row ? this.decode(row.key,row.state) : undefined;
  }
  private all():State[] {
    return this.db.prepare('SELECT key,state FROM members').all()
      .flatMap(row=>this.decode(row.key,row.state) ?? []);
  }
  private index(s:State) {
    this.summaries=undefined;
    const manual=Math.min(s.requests.manual?.time??Infinity,s.requests.admin?.time??Infinity);
    const pending=s.seq>s.done;
    let availableUntil=0;
    let repair=s.dirty ? 0 : pending ? Infinity : s.nextDue;
    for(const fact of s.profile.facts) {
      if(fact.kind!=='activity' && fact.kind!=='replyPending') {
        availableUntil=Number.MAX_SAFE_INTEGER;
        continue;
      }
      const last=Math.max(...fact.evidence.map(e=>e.at));
      const until=last+this.recentDays*dateLimit+1;
      if (fact.kind==='activity') availableUntil=Math.max(availableUntil,until);
      repair=Math.min(repair,until);
    }
    this.schedule.save({
      key:s.key,availableUntil,summary:JSON.stringify(display(s)),due:pending?nextRefresh(s):undefined,
      manual:Number.isFinite(manual)?manual:undefined,hint:s.requests.hint?.time,
      periodic:s.nextDue,served:s.draft?.lastSlice,actor:s.requests.admin?.actor,
      repair:Number.isFinite(repair)?repair:undefined,lo:s.draft?.next??s.done+1,hi:s.draft?.hi??s.seq,
    });
  }
  private save(s:State){
    this.db.prepare('INSERT OR REPLACE INTO members VALUES(?,?)').run(s.key,JSON.stringify(s));
    this.index(s);
  }
  private file(key:string){
    if(!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid member key');
    return join(this.folder,key+'.md');
  }
  private active(profile:Profile,now=Date.now()) {
    return currentProfile(profile,now-this.recentDays*dateLimit);
  }
  private writeMD(s:State,now=Date.now(),opening=false) {
    const old=s.profile;
    const dirty=s.dirty;
    s.profile=this.active(old,now);
    const path=this.file(s.key);
    try {
      const body=renderProfile(s.profile,info(s,this.scope));
      if(!existsSync(path)||readFileSync(path,'utf8')!==body)atomicText(path,body);
      s.dirty=false;
    }catch{s.dirty=true;}
    if(opening && dirty===s.dirty && old.facts.length===s.profile.facts.length &&
        old.summary.length===s.profile.summary.length)this.index(s);
    else this.save(s);
  }
  list(){
    return this.summaries??=this.schedule.summaries().map(row=>JSON.parse(String(row.summary)) as ReturnType<typeof display>);
  }
  detail(key:string) {
    const s=this.load(key);
    if(!s)return;
    s.profile=this.active(s.profile);
    // Only the editor needs ref. Never expose source IDs, quotes or legacy
    // evidence fields through the detail API.
    return {...display(s),markdown:s.revision?renderProfile(s.profile,info(s,this.scope)):'',
      facts:s.profile.facts.map(({ref,kind,topic,text})=>({ref,kind,topic,text,basisLabel:preferenceLabel(kind)}))};
  }
  available(userId:string) {
    return this.schedule.hasMemory(memberKey(this.group,userId),Date.now());
  }
  topics(userId:string) {
    const s=this.load(memberKey(this.group,userId));
    if (!s) return [];
    return separateProfile(s.profile,Date.now()-this.recentDays*dateLimit).recent.map(({ref,topic})=>({ref,topic}));
  }
  read(userId:string,level:0|1|2,query:string,recentRefs:string[]=[],identify=true) {
    const s=this.load(memberKey(this.group,userId));
    if(s)return readProfile(this.active(s.profile),level,query,identify ? idFor(s.key) : undefined,recentRefs);
  }

  lookup(userId:string,topic:string) {
    const s=this.load(memberKey(this.group,userId));
    return s ? lookupProfile(this.active(s.profile),topic) : [];
  }

  progress(key:string) {
    const s=this.load(key);
    return s && {seq:s.seq,done:s.done};
  }

  guidance(key:string) {
    const s=this.load(key);
    if (!s?.revision) return;
    const {generation}=s;
    return {
      guidance:communicationGuide(this.active(s.profile)),
      isCurrent:()=>this.load(key)?.generation===generation,
    };
  }

  observeRole(user:string,role?:string) {
    const key=memberKey(this.group,user);
    if(role)this.db.prepare(`INSERT INTO actors VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET role=excluded.role WHERE role<>excluded.role`).run(key,role);
  }
  append(m:Message,role:string|undefined,now:number) {
    if(m.groupId!==this.group||m.isSelf)return false;
    const key=memberKey(this.group,m.userId);
    const source=sourceKey(this.group,m.id);
    if(this.db.prepare('SELECT 1 FROM events WHERE source=?').get(source))return false;
    const previous=this.load(key);
    // A malformed authoritative row still owns this member key. Preserve it
    // for local recovery instead of replacing it with a fresh empty profile.
    if(!previous && this.corrupted.has(key))return false;
    const s:State=previous ?? {key,name:idFor(key),seq:0,done:0,revision:0,generation:randomUUID(),
      success:0,nextDue:now+this.every,retry:0,profile:emptyProfile(),requests:{},from:0,to:0,stats:emptyStats()};
    const text=m.text.replace(/<@[^>]+>/g,' ').trim();
    const forwarded=!!m.embedded?.length && (/^〔(?:合并转发|引用消息|聊天记录)〕$/.test(text)||!text);
    // No nested elements or image captions, even when the surrounding message has text.
    const body=forwarded || m.clipped || /^(?:@|〔.*〕)$/.test(text) ? '' : redactCredentials(text
      .replace(/(?:https?:)?\/\/\S+/gi,'〔已过滤〕'));
    s.name=m.senderName||s.name;
    s.role=role??s.role;
    this.transaction(()=>{
      this.db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)').run(source,key,++s.seq,now,m.timestamp,
        body,Number(m.attachments.some(a=>!a.quoted && !a.path && a.kind.startsWith('image'))),
        Number(forwarded),Number(!!m.mentionedBot));
      this.save(s);
    });
    return true;
  }
  // Store one receipt per admitted @ command in this room. Model calls,
  // including retries and subsequent slices, never access the counter.
  private claimMention(now:number,actor:string,source:string,limit:number) {
    const day=shanghaiDay.format(now);
    this.db.prepare('DELETE FROM mention_refreshes WHERE day<?').run(day);
    if (this.db.prepare('SELECT 1 FROM mention_refreshes WHERE source=?').get(source)) return 'duplicate' as const;
    const used=this.db.prepare('SELECT count(*) n FROM mention_refreshes WHERE day=? AND actor=?').get(day,actor);
    if (Number(used?.n)>=limit) return 'limited' as const;
    this.db.prepare('INSERT INTO mention_refreshes VALUES(?,?,?)').run(source,actor,day);
    return true as const;
  }

  claimRead(now:number,actor:string,source:string,limit:number) {
    return this.transaction(()=>this.claimMention(now,actor,source,limit));
  }

  requestMention(key:string,now:number,actor:string,source:string,limit:number) {
    return this.transaction(()=>{
      if(!this.authorized(actor))return false;
      if(this.db.prepare('SELECT 1 FROM mention_refreshes WHERE source=?').get(source))return 'duplicate' as const;
      const s=this.load(key);
      if(!s || s.seq<=s.done)return false;
      if(!s.error && ((s.requests.admin?.seq??0)>=s.seq || (s.requests.manual?.seq??0)>=s.seq))
        return 'duplicate' as const;
      const claim=this.claimMention(now,actor,source,limit);
      if (claim!==true) return claim;
      return this.request(key,'admin',now,actor,source);
    });
  }

  request(key:string,reason:Reason,when:number,actor?:string,source?:string) {
    const s=this.load(key);
    if(!s||s.seq<=s.done)return false;
    const old=s.requests[reason];
    let seq=s.seq;
    if(reason==='hint') {
      const event=this.db.prepare('SELECT seq FROM events WHERE source=? AND member=? AND body<>?').get(source??'',key,'');
      if(!event || Number(event.seq)<=s.done)return false;
      // A delayed model hint covers only the cited message, never later traffic.
      seq=Number(event.seq);
      if(old && old.seq>=seq)return false;
    }
    s.retry=0;s.error=undefined;
    s.requests[reason]={seq,time:Math.min(when,old?.time??Infinity),actor,source};
    this.save(s);
    return true;
  }
  hint(m:Message,now:number) {
    return m.groupId===this.group &&
      this.request(memberKey(this.group,m.userId),'hint',now,undefined,sourceKey(this.group,m.id));
  }
  private authorized(actor?:string) {
    if(!actor)return true;
    const role=this.db.prepare('SELECT role FROM actors WHERE key=?').get(actor)?.role;
    return role==='admin'||role==='owner';
  }
  due(now:number,allowModel=true) {
    this.cleanup(now);
    const rows=this.schedule.maintenance(now);
    if(rows.length)this.transaction(()=>{
      for(const row of rows) {
        const s=this.load(String(row.key));
        if(!s)continue;
        if(s.requests.admin && !this.authorized(s.requests.admin.actor)){
          delete s.requests.admin;
          if(!independentRefresh(s,now)){
            s.generation=randomUUID();
            s.draft=undefined;
          }
        }
        if(s.seq===s.done && s.nextDue<=now)s.nextDue=now+this.every;
        if(s.dirty || s.profile.facts.some(f=>(f.kind==='activity'||f.kind==='replyPending') &&
            f.evidence.every(e=>e.at<now-this.recentDays*dateLimit))) this.writeMD(s,now);
        else this.save(s);
      }
    });
    return this.schedule.due(now,allowModel);
  }
  private cleanup(now:number){
    if(now-this.lastCleanup<3600000)return;
    this.lastCleanup=now;
    const cutoff=now-this.keepDays*dateLimit;
    const expired=this.db.prepare("SELECT DISTINCT member FROM events WHERE created<? AND body<>''").all(cutoff);
    if(!expired.length)return;
    this.transaction(()=>{
      this.db.prepare("UPDATE events SET body='' WHERE created<?").run(cutoff);
      for(const r of expired){
        const s=this.load(String(r.member));
        if(s){s.generation=randomUUID();s.draft=undefined;s.gap=true;this.save(s);}
      }
    });
  }
  // Freeze the upper bound only when the low-priority worker actually starts.
  prepare(key:string,now:number,through?:number):Work|undefined {
    if (through!==undefined) this.cleanup(now);
    const s=this.load(key);
    if (!s || (through===undefined && s.retry>now)) return;
    const hi=Math.min(s.seq,through ?? s.seq);
    if (s.done>=hi) return;
    const actor=through!==undefined || independentRefresh(s,now) ? undefined : s.requests.admin?.actor;
    if(!this.authorized(actor))return;
    // A queued read can overtake the next background slice. Finish the
    // existing draft at its own fixed boundary, even if it covers more than
    // the read requires. Only a new draft takes its cutoff from the caller.
    let draft=s.draft;
    if(!draft) {
      const stats=this.db.prepare(`SELECT count(*) messages, sum(body<>'') original,
        sum(forwarded) forwardOnly,sum(image) images,sum(mentioned) mentionsBot
        FROM events WHERE member=? AND seq>? AND seq<=?`).get(key,s.done,hi) as unknown as Stats;
      draft={hi,next:s.done+1,offset:0,profile:s.profile,stats};
    }
    draft.profile=this.active(draft.profile,now);
    const rows=this.db.prepare(`SELECT seq,source,at,body,image,forwarded,mentioned FROM events
      WHERE member=? AND seq>=? AND seq<=? AND body<>'' ORDER BY seq LIMIT 26`)
      .all(key,draft.next,draft.hi) as unknown as ProfileEvent[];
    const events:ProfileEvent[]=[];
    const build=()=>profileInput(draft!.profile,s.revision,draft!.stats,events);
    const capacity=Math.max(3400,Buffer.byteLength(build())+1024);
    let input:string|undefined;
    for (const e of rows) {
      if(events.length===25)break;
      const offset=e.seq===draft.next?draft.offset:0;
      const body=redactCredentials(e.body).slice(offset);
      events.push({...e,body});
      if(Buffer.byteLength(build())>capacity){
        if(events.length>1){events.pop();break;}
        let part=body;
        while(part.length && Buffer.byteLength(build())>capacity){
          part=part.slice(0,Math.floor(part.length/2)).replace(/[\uD800-\uDBFF]$/,'');
          events[0]!.body=part;
        }
        if(!part.length)throw Error('Profile input too large');
        draft.next=e.seq;draft.offset=offset+part.length;break;
      }
      draft.next=e.seq+1;draft.offset=0;
    }
    if(!rows.length||events.length===rows.length && !draft.offset)draft.next=draft.hi+1;
    if(events.length)input=build();
    return {key,epoch:s.generation,revision:s.revision,lo:s.done,draft,events,input,actor};
  }
  private matches(s:State|undefined,w:Work):s is State{
    return !!s && s.revision===w.revision && s.done===w.lo && s.generation===w.epoch && this.authorized(w.actor);
  }
  private publish(s:State) {
    s.revision++;
    s.dirty=true;
    this.db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(s.key,s.revision,JSON.stringify(s.profile));
    this.db.prepare('DELETE FROM revisions WHERE member=? AND revision<?').run(s.key,s.revision-1);
    this.save(s);
  }
  commit(work:Work,raw:string|undefined,now:number) {
    const s=this.load(work.key);
    if(!this.matches(s,work))return 'stale';
    const draft=work.draft;
    if(work.input)draft.profile=applyProfile(draft.profile,work.events,raw??'');
    if(draft.next<=draft.hi){
      draft.lastSlice=now;
      s.draft=draft;s.generation=randomUUID();s.retry=0;s.error=undefined;this.save(s);return 'partial';
    }
    this.transaction(()=>{
      this.db.prepare("UPDATE events SET body='' WHERE member=? AND seq<=?").run(s.key,draft.hi);
      s.profile=this.active(draft.profile,now);s.from=s.done+1;s.to=s.done=draft.hi;
      s.stats=draft.stats;s.success=now;s.nextDue=now+this.every;
      s.draft=undefined;s.retry=0;s.error=undefined;s.generation=randomUUID();
      for(const reason of Object.keys(s.requests) as Reason[])if(s.requests[reason]!.seq<=s.done)delete s.requests[reason];
      this.publish(s);
    });
    this.writeMD(s,now);
    return 'published';
  }
  fail(key:string,now:number,code:string,work?:Work,retryMs?:number) {
    const s=this.load(key);
    if(!s || (work && !this.matches(s,work)))return;
    s.error=code;s.retry=now+(retryMs ?? this.every);
    if(retryMs===undefined && s.nextDue>now)s.retry=Math.min(s.nextDue,s.retry);
    this.save(s);
  }
  revise(key:string,revision:number,ref:string,text?:string) {
    const s=this.load(key);
    if(!s||s.revision!==revision)return false;
    const fact=s.profile.facts.find(f=>f.ref===ref);
    if(!fact)return false;
    if(text!==undefined){
      fact.text=(isReplyPreference(fact) ? preferenceText : factText).parse(text);
      if (isReplyPreference(fact)) fact.kind='replyManual';
      fact.evidence=[{source:'manual-'+randomUUID(),at:Date.now()}];
    }else{
      s.profile.facts=s.profile.facts.filter(f=>f!==fact);
      s.profile.summary=s.profile.summary.filter(v=>v!==ref);
    }
    this.invalidate(s);
    return true;
  }
  private invalidateState(s:State) {
    s.generation=randomUUID();s.draft=undefined;
    this.db.prepare('DELETE FROM revisions WHERE member=?').run(s.key);
    this.publish(s);
  }
  private invalidate(s:State) {
    this.transaction(()=>this.invalidateState(s));
    this.writeMD(s);
  }
  withdraw(messageId:string) {
    const source=sourceKey(this.group,messageId);
    let changed:State|undefined;
    this.transaction(()=>{
      const hit=this.db.prepare('SELECT member FROM events WHERE source=?').get(source);
      if(!hit)return;
      const s=this.load(String(hit.member));
      if(!s)return;
      this.db.prepare("UPDATE events SET body='' WHERE source=?").run(source);
      for(const f of s.profile.facts)f.evidence=f.evidence.filter(e=>e.source!==source);
      s.profile.facts=s.profile.facts.filter(f=>f.evidence.length && (f.kind!=='replyInferred'||f.evidence.length>=2));
      s.profile.summary=s.profile.summary.filter(id=>s.profile.facts.some(f=>f.ref===id));
      this.invalidateState(s);
      changed=s;
    });
    if(changed)this.writeMD(changed);
  }
  remove(key:string,revision:number) {
    const s=this.load(key);
    if(!s||s.revision!==revision)return false;
    rmSync(this.file(key),{force:true});
    this.transaction(()=>{
      this.db.prepare('DELETE FROM events WHERE member=?').run(key);
      this.db.prepare('DELETE FROM revisions WHERE member=?').run(key);
      this.db.prepare('DELETE FROM actors WHERE key=?').run(key);
      this.db.prepare('DELETE FROM members WHERE key=?').run(key);
      this.schedule.remove(key);
      this.summaries=undefined;
    });
    return true;
  }
}
