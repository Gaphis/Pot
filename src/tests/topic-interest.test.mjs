import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../../bin/harness/config.js';
import { configSchema } from '../../bin/harness/contracts.js';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';

const base = loadConfig(new URL('../../config/harness.json', import.meta.url));
const room = 'qq:123:group:A';

function setup({ settings, respond, ports, fail } = {}) {
  const config = configSchema.parse({
    ...base, persona: '喜欢老电影。', proactiveInterestThreshold: 8,
    continuationInterestThreshold: 5, directInterestThreshold: 5, ...settings,
  });
  const decisions = [], main = [], sent = [], plans = new Map();
  const models = new ModelRouter(config, 'deepseek', {deepseek: {
    async complete(r) {
      const data = JSON.parse(r.content);
      if (r.role === 'interest') return {text: JSON.stringify(plans.get(data.triggerIds.at(-1)))};
      assert.equal(r.role, 'main');
      main.push({data,system:r.system});
      const answer=respond?.(data) ?? {text:'自然回复'};
      return answer.acceptLookup ? {text:'',toolCall:{name:'confirm_lookup',arguments:{acknowledgement:answer.text}}}
        : {text:JSON.stringify(answer)};
    },
  }});
  const bot = new Harness(config, {
    models, onDecision: d => decisions.push(d),
    output: {async send(reply) {
      if (fail?.(reply)) throw Error('send failed');
      sent.push(reply);
      return {id:'s'+sent.length};
    }},
    ...ports,
  });
  async function turn(id, reason, interestScore, extra={}, options={}) {
    plans.set(id, {reply:true,needRag:false,reason,interestScore,...options});
    bot.receive({groupId:room,userId:'alice',text:'消息'+id,id,...extra});
    await bot.flush();
    return decisions.at(-1);
  }
  return {bot,decisions,main,sent,turn};
}

test('a topic cools in waves, signals its last reply and stays quiet across old quotes and restarts',async()=>{
  const {turn,bot,main,sent}=setup();
  await turn('start','感兴趣',9);
  for(let n=1;n<=4;n++) await turn(String(n),'延续对话',8,{userId:'speaker'+n},{continueFrom:'s'+n});
  const hints=main.slice(1).map(c=>c.data.interest);
  assert.deepEqual(hints.map(h=>h.score),[8,6.5,7,6]);
  assert.deepEqual(hints.map(h=>h.windDown),[false,false,false,true]);
  assert.equal(hints.at(-1).nextScore,4.5);
  assert.match(main.at(-1).system,/不宣布结束/);
  assert.deepEqual(sent.map(s=>s.replyToId),['start','1','2','3','4']);
  assert.equal((await turn('low','延续对话',10,{replyToId:'s1'})).reply,false);
  const snapshot=bot.gateHistories.get(room).snapshot();
  assert.doesNotMatch(snapshot.rows.join(''),/windDown|lowInterest|interestScore/);
  const next=setup({ports:{gateHistories:new Map([[room,new GateHistory('interest',snapshot)]])}});
  assert.equal((await next.turn('after','延续对话',10,{}, {continueFrom:'s5'})).reply,false);
  assert.equal((await next.turn('new','群聊问句',8)).reply,true);
  assert.equal(next.main.at(-1).data.interest,undefined);
});

test('interleaved threads, other rooms, expired topics and forgetting do not share a penalty',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
  const {turn,bot}=setup();
  await turn('film','感兴趣',9);
  await turn('song','感兴趣',9);
  await turn('film2','延续对话',9,{}, {continueFrom:'s1'});
  const film=await turn('film3','延续对话',9,{}, {continueFrom:'s1'});
  assert.equal(film.interestScore,7.5);
  const song=await turn('song2','延续对话',9,{}, {continueFrom:'s2'});
  assert.equal(song.interestScore,9);
  const other=await turn('foreign','延续对话',6,{groupId:'qq:123:group:B'},{continueFrom:'s1'});
  assert.equal(other.reply,false);
  assert.equal(other.threshold,8);
  t.mock.timers.tick(30*60000+1);
  assert.equal((await turn('old','延续对话',6,{replyToId:'s1'})).threshold,8);
  await turn('new','感兴趣',9);
  bot.forget(room);
  assert.equal((await turn('gone','延续对话',6)).reply,false);
});

test('mentions, names and requests pass low interest to Main and honor silence and observation',async()=>{
  const {turn,main,sent}=setup({settings:{directInterestThreshold:6},respond:data=>({
    text:data.interest.lowInterest?'这次我就不参加啦':'好啊',
  })});
  await turn('at','普通闲聊',1,{mentionedBot:true},{reply:false});
  await turn('name','被点名',5);
  await turn('request','直接请求',2,{}, {reply:false});
  await turn('yes','直接请求',6,{}, {reply:false});
  await turn('shh','明确要求安静',0,{mentionedBot:true});
  assert.deepEqual(main.map(c=>c.data.interest.lowInterest),[true,true,true,false]);
  assert.ok(main.every(c=>c.data.interest.mode==='direct' && c.data.interest.threshold===6));
  assert.deepEqual(sent.map(s=>s.segments[0].text),['这次我就不参加啦','这次我就不参加啦','这次我就不参加啦','好啊']);
  const watcher=setup({ports:{gateOnly:()=> 'watch'}});
  await watcher.turn('watch','被点名',1,{mentionedBot:true});
  assert.equal(watcher.main.length,0);
  assert.equal(watcher.bot.gateHistories.get(room).snapshot().topics,undefined);
});

test('a failed wind-down send does not consume a turn, and a later direct request can still be accepted',async()=>{
  const {turn,sent,main}=setup({fail:r=>r.replyToId==='fail'});
  await turn('a','感兴趣',9);
  await turn('fail','延续对话',5);
  assert.equal(main.at(-1).data.interest.windDown,true);
  assert.equal((await turn('another','延续对话',5)).reply,true);
  assert.equal((await turn('quiet','延续对话',10)).reply,false);
  await turn('explicit','被点名',3,{mentionedBot:true,replyToId:'s2'});
  assert.equal(main.at(-1).data.interest.lowInterest,true);
  assert.deepEqual(sent.map(s=>s.replyToId),['a','another','explicit']);
});

test('low-interest lookups need Main approval before an acknowledgement, then count as one reply',async()=>{
  let reads=0;
  const {turn,sent,main}=setup({
    ports:{profiles:{async get(){reads++;return '资料';}}},
    respond:data=>{
      if (data.lookupOffer && data.triggerIds[0]==='yes') return {text:'我翻一下',acceptLookup:true};
      return {text:data.lookupOffer?'这次不想翻啦':'找到了'};
    },
  });
  await turn('no','直接请求',1,{}, {needRag:true});
  assert.equal(reads,0);
  assert.equal(sent[0].segments[0].text,'这次不想翻啦');
  await turn('yes','直接请求',1,{}, {needRag:true});
  assert.equal(reads,1);
  assert.deepEqual(sent.slice(1).map(s=>s.sequence),[1,2]);
  assert.equal(main.at(-1).data.lookupOffer,undefined);
  assert.equal((await turn('more','延续对话',8,{replyToId:'s3'})).interestScore,8);
  assert.equal((await turn('again','延续对话',8,{replyToId:'s2'})).interestScore,6.5);
});

test('older topic references survive a busy room and a reload, without allowing future replies',async()=>{
  const {turn,bot}=setup();
  await turn('origin','感兴趣',9);
  const history=bot.gateHistories.get(room);
  const {messageSchema}=await import('../../bin/harness/contracts.js');
  const msg=(id,isSelf=false)=>messageSchema.parse({groupId:room,id,userId:'u',text:'旁聊',isSelf});
  for(let i=0;i<90;i++)history.append(msg('noise'+i));
  const target=msg('before');
  history.append(target);
  history.append(msg('future',true));
  assert.deepEqual(history.priorReplies(target,'future').map(m=>m.id),['s1']);
  const next=setup({ports:{gateHistories:new Map([[room,new GateHistory('interest',history.snapshot())]])}});
  const answer=await next.turn('late','延续对话',6,{}, {continueFrom:'s1'});
  assert.equal(answer.threshold,5);
  assert.equal(answer.reply,true);
});

test('new information and repetition change attention without resetting the decay',async()=>{
  const fresh=setup(), stale=setup();
  for(const ctx of [fresh,stale])await ctx.turn('a','感兴趣',9);
  const more=await fresh.turn('b','延续对话',5,{}, {topicProgress:'new'});
  const same=await stale.turn('b','延续对话',5,{}, {topicProgress:'repeat'});
  assert.equal(more.interestScore,6);
  assert.equal(more.interest.windDown,true);
  assert.equal(same.interestScore,4);
  assert.equal(same.reply,false);
  assert.equal((await fresh.turn('c','延续对话',10,{}, {topicProgress:'new'})).reply,false);
});

test('an active chat uses all three saved thresholds without rebuilding its harness or dropping history',async t=>{
  const {InterestSettings}=await import('../../bin/admin/interest-settings.js');
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=mkdtempSync(join(tmpdir(),'pot-interest-live-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'harness.json');
  writeFileSync(file,'{}');
  const {bot,turn}=setup();
  const settings=new InterestSettings(bot.config,file);
  const first=await turn('pre','感兴趣',7);
  assert.equal(first.reply,false);
  const history=bot.gateHistories.get(room);
  const next={proactiveInterestThreshold:7,continuationInterestThreshold:6,directInterestThreshold:7};
  settings.save({previous:settings.snapshot().values,next});
  assert.equal((await turn('post','感兴趣',7)).reply,true);
  assert.equal((await turn('follow','延续对话',5)).reply,false);
  const directed=await turn('ask','直接请求',6);
  assert.equal(directed.reply,true);
  assert.equal(directed.interest.lowInterest,true);
  assert.equal(bot.gateHistories.get(room),history);
});
