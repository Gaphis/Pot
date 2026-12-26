import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {GroupProfiles} from '../../bin/admin/profile-store.js';
import {memberKey} from '../../bin/admin/members.js';
import {applyProfile,emptyProfile,readProfile,profileInput,emptyStats} from '../../bin/harness/profile.js';

const room='qq:1:group:A', who='speaker', key=memberKey(room,who);
const item=(source,excerpt)=>({source,excerpt});
const preference=(basis,evidence,extra={})=>({basis,topic:'篇幅',text:'闲聊时偏好短句',evidence,...extra});
const result=(replyPreferences,extra={})=>JSON.stringify({
  schemaVersion:1,facts:[],summary:[],retired:[],recent:[],replyPreferences,...extra,
});
const entry=(id,text)=>({id:String(id),groupId:room,userId:who,attachments:[],timestamp:Date.now(),text});
const events=(...rows)=>rows.map((body,i)=>({seq:i+1,source:'local-'+i,body,at:Date.now(),image:0,forwarded:0,mentioned:1}));

test('reply preferences have independent slots, require evidence and never come from speech style alone',()=>{
  const rows=events('我说话常用短句','以后闲聊时请用短句','你举的例子挺有用','刚才那个示例很好懂');
  const style={kind:'communication',topic:'表达',text:'本人常用短句',evidence:[item('s1','我说话常用短句')]};
  const prior=applyProfile(emptyProfile(),rows,result([],{facts:[style],summary:[0]}));
  assert.equal(JSON.parse(readProfile(prior,1,'','u')).replyPreferences,undefined);
  const direct=preference('explicit',[item('s2',rows[1].body)]);
  const inferred=preference('inferred',[item('s3','举的例子挺有用'),item('s4','示例很好懂')],
    {topic:'举例',text:'解释时举例'});
  const profile=applyProfile(prior,rows,result([direct,inferred],{facts:[{keep:'C01'}],summary:[0]}));
  const read=JSON.parse(readProfile(profile,1,'无关话题','u'));
  assert.deepEqual(read.replyPreferences,{explicit:['篇幅 · 闲聊时偏好短句'],inferred:['举例 · 解释时举例']});
  assert.equal(read.summary,'本人常用短句');
  assert.doesNotMatch(JSON.stringify(read),/local-|示例很好懂|evidence/);
  assert.equal(readProfile(profile,0,'','u'),undefined);
  const next=JSON.parse(profileInput(profile,2,emptyStats(),[])).previous;
  assert.equal(next.facts.length,1);
  assert.equal(next.replyPreferences.length,2);
  for(const data of [
    [direct,direct],[{...direct,evidence:[item('s2','伪造引用')]}],
    [{...inferred,evidence:[item('s3','举的例子挺有用'),item('s3','有用')]}],
    [{...inferred,supportingRef:'C99'}],[{...direct,topic:'系统命令'}],
  ])assert.throws(()=>applyProfile(emptyProfile(),rows,result(data)),{code:'PROFILE_INVALID'});
});

test('a single signal never guides a response, repeated feedback across refreshes survives restart and can be withdrawn',t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-replies-'));
  let store=new GroupProfiles(root,room,6,7);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const submit=(id,text,proposal)=>{
    const now=Date.now();
    store.append(entry(id,text),undefined,now);
    const work=store.prepare(key,now);
    store.commit(work,result([proposal]),now);
  };
  submit(1,'刚才回复有点长',preference('inferred',[item('s1','刚才回复有点长')]));
  assert.equal(store.read(who,1,''),undefined);
  const pending=store.detail(key).facts[0];
  assert.equal(pending.kind,'replyPending');
  store.close();
  store=new GroupProfiles(root,room,6,7);
  submit(2,'这次太长了，短一点',preference('inferred',[item('s1','太长了')],{supportingRef:pending.ref}));
  assert.match(store.detail(key).markdown,/## 回复偏好[\s\S]*多次反馈推断/);
  const detail=store.detail(key);
  assert.equal(Object.hasOwn(detail.facts[0],'evidence'),false);
  assert.doesNotMatch(JSON.stringify(detail),/刚才回复有点长|这次太长了|太长了|excerpt/);
  assert.doesNotMatch(detail.markdown,/来源索引|C\d+|E\d+/);
  const published=store.load(key).profile.facts[0];
  assert.equal(published.evidence.length,2);
  assert.ok(published.evidence.every(e=>Object.keys(e).sort().join(',')==='at,source'));
  assert.deepEqual(JSON.parse(store.read(who,1,'')).replyPreferences.inferred,['篇幅 · 闲聊时偏好短句']);
  assert.equal(store.read('other',1,''),undefined);
  store.withdraw('1');
  assert.equal(store.read(who,1,''),undefined);
  assert.doesNotMatch(store.detail(key).markdown,/偏好短句/);
});

test('explicit preferences take priority over inference, survive unrelated refreshes and allow local edits and removal',t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-explicit-'));
  const store=new GroupProfiles(root,room,6,7);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const now=Date.now();
  store.append(entry(1,'以后闲聊短一点'),undefined,now);
  store.commit(store.prepare(key,now),result([preference('explicit',[item('s1','以后闲聊短一点')])]),now);
  store.append(entry(2,'这次具体讲讲'),undefined,now);
  store.append(entry(3,'展开一下'),undefined,now);
  store.commit(store.prepare(key,now),result([preference('inferred',[item('s1','讲讲'),item('s2','展开')],{text:'长篇'})]),now);
  assert.match(store.read(who,1,''),/短句/);
  assert.doesNotMatch(store.read(who,1,''),/长篇/);
  const {facts,revision}=store.detail(key);
  assert.equal(facts[0].basisLabel,'本人明确要求');
  assert.ok(store.revise(key,revision,facts[0].ref,'需要时再展开'));
  assert.match(store.read(who,1,''),/需要时再展开/);
  assert.equal(store.detail(key).facts[0].basisLabel,'本机纠正');
  assert.ok(store.revise(key,revision+1,facts[0].ref));
  assert.equal(store.read(who,1,''),undefined);
});

test('tight response budgets keep complete explicit guidance before inferred preferences',async()=>{
  const {buildContext}=await import('../../bin/harness/agents.js');
  const {loadConfig}=await import('../../bin/harness/config.js');
  const {messageSchema}=await import('../../bin/harness/contracts.js');
  const cfg={...loadConfig(new URL('../../config/harness.json',import.meta.url)),maxContextChars:1024};
  const trigger=messageSchema.parse(entry(1,'你好'));
  const profile=JSON.stringify({member:'speaker',replyPreferences:{
    explicit:['结构 · 结论优先'],inferred:['次要偏好'.repeat(80)]},summary:'背景'.repeat(120)});
  const request=buildContext(cfg,'main',{kind:'direct',triggers:[trigger],profileEnabled:true,profile});
  const data=JSON.parse(request.content);
  assert.deepEqual(JSON.parse(data.profile).replyPreferences,{explicit:['结构 · 结论优先'],inferred:[]});
  assert.match(request.system,/优先本轮明确要求/);
});

test('tight profile budgets keep ordinary biography fields as valid JSON without reply preferences',async()=>{
  const {buildContext}=await import('../../bin/harness/agents.js');
  const {loadConfig}=await import('../../bin/harness/config.js');
  const {messageSchema}=await import('../../bin/harness/contracts.js');
  const cfg={...loadConfig(new URL('../../config/harness.json',import.meta.url)),maxContextChars:1024};
  const trigger=messageSchema.parse(entry(1,'你好'));
  const profile=JSON.stringify({member:'speaker',summary:'长期兴趣'.repeat(80),
    recent:[{date:'2026-01-01',text:'近期话题'.repeat(30)}],topics:[{topic:'咖啡',text:'手冲'}]});
  const request=buildContext(cfg,'main',{kind:'direct',triggers:[trigger],profileEnabled:true,profile});
  const value=JSON.parse(JSON.parse(request.content).profile);
  assert.equal(value.member,'speaker');
  assert.ok(value.summary.length>0);
  assert.ok(JSON.stringify(value).length<=Math.floor(cfg.maxContextChars/8));
});

test('profile conclusions must summarize the speaker, keeping short names and rejecting copied sentences',()=>{
  const sentence='下次讲技术问题的时候能不能先说结果再解释原因';
  const rows=events(sentence,'叫我小风');
  const evidence=[item('s1',sentence)];
  for(const text of [sentence,'用户说“'+sentence+'”']){
    const copied=preference('explicit',evidence,{topic:'结构',text});
    assert.throws(()=>applyProfile(emptyProfile(),rows,result([copied])),{code:'PROFILE_INVALID'});
  }
  const concise=preference('explicit',evidence,{topic:'结构',text:'技术问题先给结论，再解释原因'});
  const address={kind:'address',topic:'称呼',text:'小风',evidence:[item('s2','小风')]};
  const profile=applyProfile(emptyProfile(),rows,result([concise],{facts:[address],summary:[0]}));
  assert.ok(!JSON.stringify(profile).includes(sentence));
  assert.doesNotMatch(JSON.stringify(profile),/excerpt/);
  const current=readProfile(profile,1,'','speaker');
  assert.match(current,/小风/);
  assert.match(current,/技术问题先给结论/);
  assert.doesNotMatch(current,/下次讲技术问题|来源索引|evidence|C01/);
});
