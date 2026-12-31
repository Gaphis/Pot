import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase,openReadOnly} from '../../bin/harness/sqlite.js';
import {Harness} from '../../bin/harness/harness.js';
import {loadConfig} from '../../bin/harness/config.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {UsageMeter} from '../../bin/harness/usage.js';
import {TaskLedger} from '../../bin/harness/tasks/ledger.js';
import {AdminEvents} from '../../bin/admin/events.js';
import {sessionDelivery} from '../../bin/admin/session/delivery.js';
import {currentTurnId} from '../../bin/harness/turn.js';
import {modelReply} from './tool-fixtures.mjs';

test('merged messages, retries, tool receipts, a queued follow-up and diagnostics share only a host trace',
  {timeout:5000},async t=>{
    const dir=mkdtempSync(join(tmpdir(),'pot-trace-'));
    const file=join(dir,'usage.json'),db=join(dir,'jobs.sqlite');
    const old=openDatabase(db);
    old.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY,room TEXT NOT NULL,owner TEXT NOT NULL,tool TEXT NOT NULL,"+
      "updated INTEGER NOT NULL,state TEXT NOT NULL,delivery TEXT NOT NULL,result BLOB)");
    old.prepare("INSERT INTO tasks VALUES('old','r','u','task',?,'completed','sent',NULL)").run(Date.now());
    old.close();
    const config={...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0,maxBatch:2};
    const ledger=new TaskLedger(db),meter=new UsageMeter(file),events=new AdminEvents();
    const calls=[],sent=[],tasks=[],pending=Promise.withResolvers();
    const provider={async complete(req){
      const data=JSON.parse(req.content);
      calls.push({turnId:currentTurnId(),req});
      if (calls.length===1) return {text:'malformed'};
      if (req.role==='interest') return modelReply({reply:true,reason:'直接请求',interestScore:9});
      if (!data.web && data.triggerIds.includes('two'))
        return modelReply({text:'我去查一下',webFetch:{prompt:'公开资料'}});
      return modelReply({text:'已完成'});
    }};
    const models=new ModelRouter(config,'deepseek',{deepseek:provider},event=>{
      events.usage(event);
      meter.record(event);
    });
    const adapter={async send(reply){sent.push(reply);return {id:'sent'+sent.length};}};
    const host=new Harness(config,{models,ledger,onDecision:events.onDecision,
      onTask:task=>{tasks.push(task);events.task(task);},
      output:sessionDelivery({events,adapter:()=>adapter,canReply:()=>true,archive:{sent:(_,r)=>r}}),
      research:()=>pending.promise,
    });
    t.after(async()=>{
      await host.stop();
      await meter.close();
      ledger.close();
      rmSync(dir,{force:true,recursive:true});
    });
    const receive=(id,room='first',mentionedBot=false)=>{
      const m={id,text:'测试'+id,userId:'private-member',groupId:'qq:1:group:'+room,mentionedBot};
      host.receive(m);
      events.record('live','user',m.text,'',undefined,undefined,undefined,m);
    };
    receive('one');
    receive('two');
    const cursor=events.version;
    await host.scheduler.idle();
    const trace=calls[0].turnId;
    assert.match(trace,/^[a-f0-9-]{36}$/);
    assert.deepEqual(events.since(cursor).live.updates.map(u=>u.row.turnId),[trace,trace]);
    assert.equal(host.delegations.snapshot(()=>'*')[0].turnId,trace);
    receive('one','other',true);
    await host.scheduler.idle();
    pending.resolve({status:'found',sources:[],summary:'资料'});
    await host.flush();
    const other=events.entries.live.filter(e=>e.type==='user').at(-1).turnId;
    assert.ok(other && other!==trace);
    assert.deepEqual(calls.map(c=>c.turnId),[trace,trace,trace,other,other,trace]);
    assert.deepEqual(events.entries.live.filter(e=>e.type==='bot').map(e=>[e.turnId,e.delivery]),
      [[trace,'receipt'],[other,'result'],[trace,'result']]);
    assert.equal(events.entries.live.find(e=>e.decision).turnId,trace);
    assert.equal(events.entries.log.find(e=>e.text.includes('重试')).turnId,trace);
    assert.equal(tasks.find(t=>t.id.startsWith('background-')).turnId,trace);
    assert.deepEqual(meter.snapshot().recent.map(r=>r.turnId),calls.map(c=>c.turnId).reverse());
    assert.equal(currentTurnId(),undefined);
    assert.ok(!JSON.stringify([calls.map(c=>c.req),sent]).includes(trace));
    await meter.flush();
    const diagnostic=readFileSync(join(dir,'usage.diagnostics.json'),'utf8');
    assert.equal(JSON.parse(diagnostic).at(-1).turnId,trace);
    assert.doesNotMatch(diagnostic,/private-member|测试|group:first|公开资料/);
    assert.ok(!readFileSync(file,'utf8').includes(trace));
    const verify=openReadOnly(db);
    try {
      assert.deepEqual(verify.prepare('SELECT turn_id FROM tasks ORDER BY rowid').all().map(r=>r.turn_id),[null,trace]);
    } finally { verify.close(); }
  });

test('retained decisions and short-message costs contain only bounded diagnostic fields',async t=>{
  const {TurnIndex}=await import('../../bin/admin/turn-index.js');
  const {inTurn,newTurnId}=await import('../../bin/harness/turn.js');
  const {shortOnly}=await import('../../bin/harness/chat/interest-gate.js');
  const dir=mkdtempSync(join(tmpdir(),'pot-trace-'));
  const file=join(dir,'turns.json');
  const events=new AdminEvents();
  const id=newTurnId();
  events.trace=new TurnIndex(file,events.changed);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const eligible=extra=>shortOnly({kind:'batch',triggers:[{text:'🐈‍⬛',attachments:[],...extra}]});
  assert.ok(eligible({}));
  assert.ok(eligible({text:'好'}));
  assert.ok(eligible({text:'〔QQ表情 #1〕',segments:[{type:'text',origin:'author',inline:[{type:'face',id:1}]}]}));
  assert.equal(eligible({mentionedBot:true}),false);
  assert.equal(eligible({replyToId:'private'}),false);
  inTurn(id,()=>{
    events.usage({role:'interest',turnId:id,usage:{input:40,output:9},target:{model:'private'}});
    events.onDecision({reply:false,reason:'private',interestScore:3,threshold:8,count:1,
      sample:{scope:'private',kind:'batch',short:true}});
    events.task({id:'1',groupId:'private',sourceIds:[],turnId:id,state:'completed',kind:'batch',outcome:'skipped'});
  });
  assert.deepEqual(events.shortPreview(['private']).private,{tokens:49,count:1});
  await events.trace.close();
  assert.doesNotMatch(readFileSync(file,'utf8'),/private/);
  const restored=new TurnIndex(file,()=>{});
  assert.equal(restored.snapshot()[0].gate,'threshold');
  assert.equal(restored.snapshot()[0].turnId,id);
  await restored.close();
});
