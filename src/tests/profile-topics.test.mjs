import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openDatabase} from '../../bin/harness/sqlite.js';
import {GroupProfiles,hash} from '../../bin/admin/profile-store.js';
import {memberKey} from '../../bin/admin/members.js';
import {translate} from '../../bin/plugin/qq/gateway.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {loadConfig} from '../../bin/harness/config.js';

const cfg=loadConfig(new URL('../../config/harness.json',import.meta.url));
const room='qq:123:group:ABC', user='member', now=Date.now(), day=86400000;
const key=memberKey(room,user);
const entry=(id,text,at=now)=>({groupId:room,userId:user,id:String(id),timestamp:at,text,attachments:[]});
const ask='帮我查一下示例游戏有没有上线新版';
const topic={topic:'示例游戏版本',text:'近期问过示例游戏的发布进度',evidence:[{source:'s1',excerpt:ask}]};
const outcome=(facts=[],summary=[],recent=[])=>JSON.stringify({schemaVersion:1,facts,summary,recent,retired:[]});
function folder(t) {
  const base=mkdtempSync(fileURLToPath(new URL('../../tmp/topic-',import.meta.url)));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  return base;
}

test('v1 activities are excluded from long-term summaries, stored and recalled only as current topics',t=>{
  const base=folder(t);
  let store=new GroupProfiles(base,room,6,7);
  t.after(()=>store.close());
  store.append(entry(1,ask),undefined,now);
  const work=store.prepare(key,now);
  store.commit(work,outcome([{kind:'activity',...topic}],[0]),now);
  store.close();
  const path=join(base,'groups',hash(room));
  const db=openDatabase(join(path,'state.sqlite'),'NORMAL');
  const stmt=db.prepare('SELECT state FROM members WHERE key=?');
  const old=JSON.parse(stmt.get(key).state);
  old.profile.summary=['C01'];
  old.profile.facts[0].evidence[0].excerpt=ask; // Pre-migration data.
  db.prepare('UPDATE members SET state=? WHERE key=?').run(JSON.stringify(old),key);
  db.close();
  store=new GroupProfiles(base,room,6,7);
  assert.deepEqual(store.topics(user),[{ref:'C01',topic:topic.topic}]);
  assert.equal(store.read(user,1,ask),undefined);
  assert.equal(store.read(user,2,topic.topic),undefined);
  assert.equal(store.read(user,1,ask,['C99']),undefined);
  assert.equal(JSON.parse(store.read(user,1,ask,['C01'])).recent[0].text,topic.text);
  const view=store.detail(key);
  assert.equal(view.revision,1);
  assert.equal(view.cursor,1);
  assert.equal(Object.hasOwn(view.facts[0],'evidence'),false);
  assert.ok(!JSON.stringify(view).includes(ask));
  assert.doesNotMatch(view.markdown,/来源索引|本人序号|C01|E01/);
  assert.doesNotMatch(view.markdown.split('## 近期话题')[0],/示例游戏/);
  assert.match(view.markdown.split('## 近期话题')[1],/示例游戏/);
  const file=join(path,'members',key+'.md');
  assert.equal(readFileSync(file,'utf8'),view.markdown);
  store.due(now+8*day);
  assert.deepEqual(store.topics(user),[]);
  assert.doesNotMatch(readFileSync(file,'utf8'),/示例游戏/);
  assert.equal(store.detail(key).cursor,1);
});

test('stable facts and temporary observations use independent evidence and windows',t=>{
  const base=folder(t), store=new GroupProfiles(base,room,6,7);
  t.after(()=>store.close());
  const steady='我长期偏好用文字交流';
  store.append(entry(1,ask),undefined,now);
  store.append(entry(2,steady),undefined,now);
  const w=store.prepare(key,now);
  const fact={kind:'communication',topic:'交流方式',text:'偏好文字交流',evidence:[{source:'s2',excerpt:steady}]};
  assert.throws(()=>store.commit(w,outcome([fact],[0],[{...topic,evidence:[{source:'s2',excerpt:ask}]}]),now),{code:'PROFILE_INVALID'});
  assert.equal(store.detail(key).cursor,0);
  store.commit(w,outcome([fact],[0],[topic]),now);
  const brief=JSON.parse(store.read(user,1,''));
  assert.equal(brief.summary,'偏好文字交流');
  assert.equal(brief.recent,undefined);
  store.append(entry(3,'今天只是路过'),undefined,now+day);
  const next=store.prepare(key,now+day);
  const previous=JSON.parse(next.input).previous;
  assert.deepEqual(previous.recentTopics,[topic.topic]);
  assert.deepEqual(previous.facts.map(f=>f.ref),['C01']);
  assert.equal(previous.facts[0].kind,'communication');
  store.commit(next,outcome([{keep:'C01'}],[0]),now+day);
  assert.equal(store.topics(user)[0].ref,'C02');
  store.withdraw('1');
  assert.equal(store.topics(user).length,0);
  assert.equal(JSON.parse(store.read(user,1,'')).summary,'偏好文字交流');
});

test('the gate sees titles only and cannot use another focused speaker’s references',async()=>{
  const requests=[], chosen=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(request){
    const data=JSON.parse(request.content);
    requests.push({role:request.role,data});
    if(request.role==='interest'){
      const id=data.triggerIds.at(-1);
      return {text:JSON.stringify({reply:true,needRag:false,interestScore:9,
        recentRefs:id==='1'?[]:['C01','C99'],focus:id==='4'?[0]:undefined})};
    }
    return {text:'{"text":"ok"}'};
  }}});
  const bot=new Harness(cfg,{models,profileEnabled:()=>true,
    profiles:{topics:()=>[{ref:'C01',topic:topic.topic}],
      async get(group,uid,level,query,refs=[]){
        chosen.push([uid,...refs]);
        if(refs.length)return JSON.stringify({recent:[{text:topic.text}]});
      }},
    output:{async send(){}}});
  bot.receive(entry(1,'换个话题'));await bot.flush();
  bot.receive(entry(2,'继续说上次的事'));await bot.flush();
  bot.receive({...entry(3,'前者'),userId:'other'});bot.receive(entry(4,'后者'));await bot.flush();
  assert.deepEqual(chosen,[[user],[user,'C01'],['other']]);
  const gates=requests.filter(c=>c.role==='interest');
  assert.ok(gates.every(c=>c.data.recentTopics[0].topic===topic.topic));
  assert.ok(gates.every(c=>!JSON.stringify(c.data).includes(topic.text)));
  const mains=requests.filter(c=>c.role==='main');
  assert.deepEqual(mains.map(c=>!!c.data.profile),[false,true,false]);
  assert.ok(mains.every(c=>!c.data.recentTopics));
  assert.doesNotMatch(JSON.stringify(mains.at(-1)),/示例游戏/);
});

test('a text-free QQ forward updates statistics only, including when the inner name resembles a statement',t=>{
  const store=new GroupProfiles(folder(t),room,6,7);
  t.after(()=>store.close());
  const {message}=translate('123','GROUP_MESSAGE_CREATE',{id:'msg',timestamp:new Date().toISOString(),group_openid:'ABC',
    author:{member_openid:user},content:'[群聊的聊天记录]\n=== 消息 1 ===\n[发送者] 我喜欢咖啡\n[附件1] 类型:图片 文件名:a.jpg 尺寸:800x600'});
  store.append(message,undefined,now);
  const work=store.prepare(key,now);
  assert.equal(work.input,undefined);
  assert.equal(work.draft.stats.forwardOnly,1);
  assert.equal(work.draft.stats.original,0);
});
