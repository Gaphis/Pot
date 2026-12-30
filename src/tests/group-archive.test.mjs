import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroupArchive } from '../../bin/harness/group-archive.js';
import { hash, sourceKey } from '../../bin/admin/profile-store.js';
import { memberKey, idFor } from '../../bin/admin/members.js';
import { fingerprint } from '../../bin/bridge/image-file.js';
import { Controller } from '../../bin/admin/controller.js';
import { ImageCache } from '../../bin/admin/images.js';
import { loadConfig } from '../../bin/harness/config.js';
import { translate, QQGateway } from '../../bin/plugin/qq/gateway.js';
import { decode } from '../../bin/plugin/onebot11/codec.js';
import { directRouter } from './role-fixtures.mjs';

const config = loadConfig(new URL('../../config/harness.json',import.meta.url));
const group = 'qq:123:group:G';
const at = Date.now();
const image = Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.from('sensitive image bytes')]);
const message = (id,text,extra={}) => ({
  id:String(id),groupId:group,userId:'secret-member',text,timestamp:at,attachments:[],...extra,
});
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(),'pot-archive-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function open(t,dir,allowed=()=>true) {
  const archive = new GroupArchive(dir,allowed,()=>assert.fail('storage unavailable'));
  t.after(()=>archive.close());
  return archive;
}

test('the last repeat stores scoped fingerprints only and follows archive visibility, retention and clearing',async t=>{
  t.mock.timers.enable({apis:['Date'],now:at});
  let allowed=true;
  const archive=new GroupArchive(folder(t),()=>allowed,()=>assert.fail('archive failure'),1);
  const first=message('one','caption',{attachments:[{kind:'image/png',id:'original'}]});
  const second=message('two','caption',{attachments:[{kind:'image/jpeg',id:'copy'}],userId:'bob'});
  const output=Buffer.from('second encoding');
  const echo={groupId:group,repeat:true,sourceIds:['one','two'],replyToId:'two',
    segments:[{type:'text',text:'caption'},{type:'image',data:output}]};
  try {
    archive.receive(first);
    archive.receive(second);
    archive.image(first,'original',fingerprint(image));
    archive.image(second,'copy',fingerprint(output));
    archive.sent(echo,{id:'echo1'});
    archive.close();
    allowed=false;
    assert.equal(archive.lastRepeat(group),undefined);
    allowed=true;
    assert.deepEqual(archive.lastRepeat(group),{
      caption:sourceKey(group,'caption'),images:[fingerprint(output),fingerprint(image)],
    });
    archive.withdraw(group,'two');
    assert.equal(archive.lastRepeat(group),undefined);
    archive.sent(echo,{id:'late'});
    assert.equal(archive.lastRepeat(group),undefined);
    archive.receive(message('three','new'));
    const next={...echo,replyToId:'three',sourceIds:['three'],segments:[{type:'text',text:'new'}]};
    archive.sent(next,{id:'echo2'});
    assert.deepEqual(archive.lastRepeat(group),{caption:sourceKey(group,'new'),images:[]});
    const count=()=>archive.rooms.get(group).db.prepare('SELECT count(*) AS n FROM last_repeat').get().n;
    assert.equal(count(),1);
    t.mock.timers.tick(86400001);
    assert.equal(archive.lastRepeat(group),undefined);
    await archive.clear(group);
    assert.equal(count(),0);
  } finally { archive.close(); }
});

test('group history survives restart, paginates beyond the live window and scopes identity and reply links',t=>{
  const dir=folder(t);
  const first=open(t,dir);
  const other='qq:123:group:H';
  const alt='qq:456:group:G';
  first.receive(message(0,'start %_中文'),{current:hash('opaque-idx')});
  first.receive(message(0,'elsewhere',{groupId:other}));
  first.receive(message(0,'another bot',{groupId:alt}));
  first.receive(message(1,'skip',{groupId:'qq:123:friend:G'}));
  for(let i=1;i<=270;i++)first.receive(message(i,'entry '+i));
  first.close();
  const archive=open(t,dir);
  assert.equal(archive.receive(message(0,'replayed')),false);
  archive.receive(message(271,'reply'),{parent:hash('opaque-idx')});
  const page=archive.page(group,{limit:2});
  assert.deepEqual(page.items.map(r=>r.text),['reply','entry 270']);
  assert.equal(page.items[0].reply,sourceKey(group,'0'));
  assert.deepEqual(archive.page(group,{before:page.before,limit:2}).items.map(r=>r.text),['entry 269','entry 268']);
  const found=archive.page(group,{query:'%_中文'}).items;
  assert.equal(found.length,1);
  assert.equal(found[0].sender,idFor(memberKey(group,'secret-member')));
  assert.notEqual(archive.page(other).items[0].sender,found[0].sender);
  assert.equal(archive.page(alt).items[0].text,'another bot');
  assert.throws(()=>archive.page('qq:123:friend:G'));
  assert.equal(readdirSync(join(dir,'groups')).length,3);
});

test('group database and WAL never receive media payloads, temporary URLs, credentials or nested transcripts',t=>{
  const dir=folder(t);
  const archive=open(t,dir);
  const secret='do-not-store';
  const mediaURL='https://cdn.example/'+secret+'?rkey='+secret;
  const credentials=['Bearer abcdefghijklmnopqrstuvwxyz','github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
    'access_token=abcdefghijklmnop','app_secret=abcdefghijklmnop','token=x','"api_key":"tiny"',
    '-----BEGIN OPENSSH PRIVATE KEY-----'];
  const publicURL='https://example.org/docs?query=token';
  archive.receive(message('first','caption '+mediaURL+' '+credentials.join(' ')+' '+publicURL,{
    embedded:[{text:secret,path:'1',kind:'forward'}],
    attachments:[{kind:'image/png',id:mediaURL,description:secret},{id:'temp-'+secret,kind:'audio'}],
  }));
  archive.image(message('first',''),mediaURL,fingerprint(image));
  archive.receive(message(2,'/draw auth '+secret));
  archive.receive(message(3,'/update personality '+secret));
  archive.receive(message('ignored','/other '+secret));
  archive.receive(message('ignored-at','<@123> /unused '+secret,{mentionedBot:true}));
  archive.receive(message(4,'quote /draw auth '+secret));
  archive.sent({groupId:group,replyToId:'first',segments:[
    {type:'text',text:'ok'},{type:'image',data:image},
  ]},{id:'bot-reply',reference:hash(secret)});
  const items=archive.page(group).items;
  assert.equal(items.length,3);
  assert.equal(items[0].sender,null);
  assert.equal(items[0].reply,items[2].id);
  assert.equal(items[0].media[0].sha256,fingerprint(image));
  assert.equal(items[2].media[0].sha256,fingerprint(image));
  assert.deepEqual(items[2].media.map(a=>a.kind),['image','audio','forward']);
  assert.equal(new Set(items[2].media.map(a=>a.id)).size,3);
  assert.ok(items[2].text.includes(publicURL));
  for(const value of credentials)assert.ok(!items[2].text.includes(value));
  const storage=join(dir,'groups',hash(group));
  const check=()=>{
    for(const name of readdirSync(storage)){
      const path=join(storage,name);
      assert.match(name,/^messages\.sqlite(?:-(?:shm|wal))?$/);
      const raw=readFileSync(path);
      for(const value of [secret,mediaURL,...credentials,'secret-member','sensitive image bytes',image.toString('base64')])
        assert.equal(raw.includes(value),false);
    }
  };
  check();
  archive.close();
  check();
  if(process.platform!=='win32')assert.equal(statSync(join(storage,'messages.sqlite')).mode&0o777,0o600);
});

test('OneBot media-only messages have unique opaque references and failed storage leaves chat available',t=>{
  const dir=folder(t);
  const archive=open(t,dir);
  const m=decode({selfId:'123',groups:['99'],friends:[]},{
    post_type:'message',message_type:'group',time:123,self_id:123,user_id:5,group_id:99,message_id:8,
    message:['image','record','video','file'].map(type=>({type,data:{file:'base64://opaque',url:'https://private'}})),
  });
  archive.receive(m);
  const item=archive.page(m.groupId).items[0];
  assert.deepEqual(item.media.map(a=>a.kind),['image','audio','video','file']);
  assert.ok(item.media.every(a=>/^[a-f0-9]{64}$/.test(a.id)));
  assert.doesNotMatch(JSON.stringify(item),/opaque|private/);
  const invalid=join(dir,'bad');
  writeFileSync(invalid,'blocked');
  let warnings=0;
  const failed=new GroupArchive(invalid,()=>true,()=>warnings++);
  assert.equal(failed.receive(m),true);
  assert.equal(failed.receive(m),true);
  assert.equal(warnings,1);
});

test('QQ archive follows read permissions, includes voice and confirmed responses and survives a session restart',async t=>{
  const dir=folder(t);
  const models=directRouter(config);
  const images=new ImageCache(join(dir,'cache'),config.imageCache,models,async()=>image);
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('test');});
  t.mock.method(QQGateway.prototype,'send',async r=>{
    if(r.replyToId==='bad')throw Error('offline');
    return {id:'reply-'+r.replyToId};
  });
  const panel=new Controller({config,file:join(dir,'admin.local.json'),models,allowSend:true,
    initialUrl:'ws://127.0.0.1:6700',perPeer:true,images});
  t.after(async()=>{await panel.shutdown();images.close();});
  const connect=()=>panel.action('qq-connect',{appId:'123',appSecret:'test-only-fixture'});
  const mode=(read,reply)=>panel.action('qq-mode',{appId:'123',kind:'group',id:'G',read,reply});
  const query={group:hash(group)};
  const rows=()=>panel.groupMessages(query).items;
  const push=(id,content,attachments=[])=>{
    const frame=translate('123','GROUP_AT_MESSAGE_CREATE',{
      id,content,group_openid:'G',author:{member_openid:'M'},timestamp:new Date().toISOString(),attachments,
    });
    if(frame)hooks.receive(frame.peer,frame.message,frame.images,frame.sender);
  };
  await connect();
  push('unread','not authorized');
  assert.throws(rows);
  assert.equal(existsSync(join(dir,'memory','groups',hash(group),'messages.sqlite')),false);
  await mode(true,false);
  push('v','',[{content_type:'voice',url:'private',asr_refer_text:'private'}]);
  push('a','hello',[{content_type:'image/png',url:'fixture'}]);
  await panel.live.flush();
  assert.equal(rows().length,2);
  assert.equal(rows()[0].media[0].sha256,fingerprint(image));
  assert.equal(rows()[1].media[0].kind,'audio');
  assert.equal(panel.snapshot().counts.sent,0);
  await mode(true,true);
  push('ok','question');
  await panel.live.flush();
  assert.equal(rows()[0].sender,null);
  assert.equal(rows()[0].reply,rows()[1].id);
  push('bad','unsent');
  await panel.live.flush();
  assert.equal(rows().length,5);
  await panel.action('disconnect',{});
  assert.throws(rows);
  await connect();
  push('ok','question');
  await panel.live.flush();
  assert.equal(rows().length,5);
  assert.equal(panel.snapshot().counts.sent,1);
  const through=panel.groupMessages(query).through;
  await mode(false,false);
  push('revoked','no');
  assert.throws(rows);
  await assert.rejects(panel.action('archive-clear',{...query,through,confirmed:true}),/授权/);
  await mode(true,false);
  assert.equal(rows().length,5);
  assert.throws(()=>panel.groupMessages({group:'../other'}));
  assert.throws(()=>panel.groupMessages({...query,limit:101}));
  await assert.rejects(panel.action('archive-clear',query));
  assert.equal(rows().length,5);
  await panel.action('archive-clear',{...query,through,confirmed:true});
  assert.equal(rows().length,0);
  push('retained','retained after leaving');
  await panel.live.flush();
  hooks.membership('G',false);
  assert.throws(rows);
  await panel.action('qq-forget',{});
  assert.throws(rows);
  const stored=open(t,join(dir,'memory'));
  assert.deepEqual(stored.page(group).items.map(m=>m.text),['retained after leaving']);
});

test('group retention is opt-in, prunes attached rows and bounds stored text and sparse search pages',async t=>{
  const dir=folder(t);
  const archive=open(t,dir);
  archive.receive(message('expired','old',{timestamp:Date.now()-8*86400000,attachments:[{id:'test',kind:'image'}]}));
  archive.receive(message('long','字'.repeat(10000)+'tail marker'));
  assert.equal(archive.page(group).items.length,2);
  archive.close();
  const kept=new GroupArchive(dir,()=>true,()=>assert.fail('storage'),7);
  t.after(()=>{kept.stopMaintenance();kept.close();});
  const before=kept.room(group).db;
  assert.equal(kept.receive(message('current','new traffic')),true);
  assert.equal(before.prepare('SELECT count(*) AS n FROM media').get().n,1);
  assert.equal(kept.page(group).items.length,2);
  assert.equal(before.prepare('SELECT count(*) AS n FROM media').get().n,1);
  await kept.maintain();
  const {items}=kept.page(group);
  assert.equal(items.length,2);
  assert.equal(items[1].clipped,true);
  assert.equal(kept.page(group,{query:'tail marker'}).items.length,0);
  const db=kept.rooms.get(group).db;
  assert.equal(db.prepare('SELECT count(*) AS n FROM media').get().n,0);
  assert.ok(db.prepare('SELECT length(CAST(body AS BLOB)) AS n FROM messages').get().n<=16384);
  kept.receive(message('needle','find this'));
  for(let i=0;i<512;i++)kept.receive(message(i,'other'));
  const first=kept.page(group,{query:'find this'});
  assert.deepEqual(first.items,[]);
  assert.ok(first.before);
  const second=kept.page(group,{before:first.before,query:'find this'});
  assert.deepEqual(second.items.map(r=>r.text),['find this']);
  assert.equal(second.before,undefined);
});

test('archive search excludes expired rows from the 512-message boundary before the backlog is purged',t=>{
  const dir=folder(t);
  const store=open(t,dir);
  store.receive(message('match','visible'));
  const old=Date.now()-10*86400000;
  for(let i=0;i<900;i++)store.receive(message(i,'expired',{timestamp:old}));
  store.close();
  const current=new GroupArchive(dir,()=>true,()=>assert.fail('storage'),2);
  t.after(()=>current.close());
  const page=current.page(group,{query:'visible'});
  assert.deepEqual(page.items.map(m=>m.text),['visible']);
  assert.equal(page.before,undefined);
});

test('confirmed clear removes one group including media, preserving traffic arriving between batches',async t=>{
  const dir=folder(t),archive=open(t,dir);
  const other='qq:123:group:H';
  archive.receive(message('other','second room',{groupId:other}));
  for(let i=0;i<270;i++)archive.receive(message(i,'clear',{attachments:[{id:'pic',kind:'image'}]}));
  const pending=archive.clear(group);
  archive.receive(message('later','new traffic'));
  await pending;
  assert.deepEqual(archive.page(group).items.map(r=>r.text),['new traffic']);
  assert.equal(archive.rooms.get(group).db.prepare('SELECT count(*) AS n FROM media').get().n,0);
  assert.equal(archive.page(other).items[0].text,'second room');
});

test('retention maintenance prunes closed groups without granting read access or clearing profile data',async t=>{
  const dir=folder(t),archive=open(t,dir);
  const {setTimeout:delay}=await import('node:timers/promises');
  const folderPath=join(dir,'groups',hash(group)),profile=join(folderPath,'state.sqlite');
  archive.receive(message('old','expired',{timestamp:Date.now()-10*86400000}));
  archive.receive(message('new','keep'));
  writeFileSync(profile,'separate');
  archive.close(group);
  const cleanup=open(t,dir,()=>false);
  t.after(()=>cleanup.stopMaintenance());
  cleanup.maintain(7);
  assert.throws(()=>cleanup.page(group));
  for(let i=0;i<100 && archive.page(group).items.length>1;i++)await delay(5);
  assert.deepEqual(archive.page(group).items.map(m=>m.text),['keep']);
  assert.equal(readFileSync(profile,'utf8'),'separate');
});

test('a clear uses the confirmed cursor, cannot erase a later arrival on retry and keeps opaque replay protection',async t=>{
  const dir=folder(t);
  const first=open(t,dir);
  first.receive(message('old','original'));
  const {through}=first.page(group);
  first.receive(message('before-handler','arrived after confirmation'));
  await first.clear(group,through);
  assert.deepEqual(first.page(group).items.map(m=>m.text),['arrived after confirmation']);
  const next=first.page(group).through;
  await first.clear(group,next);
  first.close();
  const second=open(t,dir);
  assert.equal(second.receive(message('old','must not run')),false);
  assert.equal(second.receive(message('before-handler','must not run')),false);
  assert.equal(second.receive(message('another','new traffic')),true);
  await second.clear(group,next);
  assert.deepEqual(second.page(group).items.map(m=>m.text),['new traffic']);
  assert.ok(second.page(group).through>next);
});

test('recalled entries remain visible with a flag, early notices suppress late delivery and expired traffic stays skipped',t=>{
  const dir=folder(t);
  const archive=new GroupArchive(dir,()=>true,()=>assert.fail(),2);
  t.after(()=>archive.close());
  archive.receive(message(1,'kept for archive'));
  archive.withdraw(group,'1');
  archive.withdraw(group,'2');
  archive.close();
  assert.equal(archive.receive(message(1,'replay')),false);
  assert.equal(archive.receive(message(2,'late')),false);
  assert.equal(archive.receive(message(3,'past cutoff',{timestamp:Date.now()-4*86400000})),false);
  assert.deepEqual(archive.page(group).items.map(r=>[r.text,r.withdrawn]),[['kept for archive',true]]);
});

test('late replies inherit recall visibility across receipts, reference indexes, reordering and reopen',async t=>{
  const {openDatabase}=await import('../../bin/harness/sqlite.js');
  const dir=folder(t),archive=open(t,dir);
  const file=join(dir,'groups',hash(group),'messages.sqlite');
  archive.receive(message('origin','old'));
  archive.receive(message('child','child',{replyToId:'origin'}),{current:hash('child-index')});
  archive.withdraw(group,'origin');
  const late=archive.sent({groupId:group,replyToId:'child',segments:[{type:'text',text:'late receipt'}]},{id:'bot'});
  assert.equal(late.modelHidden,true);
  assert.equal(archive.receive(message('reply','new reply',{replyToId:'bot'}),undefined,'model'),false);
  archive.receive(message('ref','by index'),{parent:hash('child-index')});
  archive.withdraw(group,'missing');
  archive.receive(message('grandchild','arrived first',{replyToId:'parent'}));
  archive.receive(message('parent','arrived last',{replyToId:'missing'}));
  archive.receive(message('unrelated','keep'));
  archive.close();
  assert.equal(archive.receive(message('next','one more',{replyToId:'ref'}),undefined,'model'),false);
  assert.deepEqual(archive.page(group).items.filter(x=>x.withdrawn).map(x=>x.text),['old']);
  assert.equal(archive.page(group).items.length,9);
  archive.close();
  const db=openDatabase(file);
  try {
    assert.deepEqual(db.prepare('SELECT body FROM model_messages').all().map(row=>row.body),['keep']);
    // Simulate a previous build that installed the view but missed late replies.
    db.exec("UPDATE messages SET model_hidden=0 WHERE body IN ('late receipt','new reply','one more'); PRAGMA user_version=0");
  } finally {db.close();}
  archive.page(group);
  archive.close();
  const upgraded=openDatabase(file);
  try {
    assert.deepEqual(upgraded.prepare('SELECT body FROM model_messages').all().map(row=>row.body),['keep']);
  } finally {upgraded.close();}
});

test('an expired proactive result keeps an internal recall link without reusing the QQ wire id',async t=>{
  const {resultTarget}=await import('../../bin/harness/qq-reply.js');
  const archive=open(t,folder(t));
  const original=message('orig','查一下');
  archive.receive(original);
  const target=resultTarget(group,'orig',Date.now()-360000,'ref');
  assert.equal(target.proactive,true);
  assert.equal(target.replyToId,undefined);
  archive.sent({groupId:group,...target,segments:[{type:'text',text:'recovered'}],sourceIds:['orig']},{id:'result'});
  assert.equal(archive.page(group).items[0].reply,sourceKey(group,'orig'));
  archive.withdraw(group,'orig');
  assert.equal(archive.quote(message('ask','what',{replyToId:'result'})),undefined);
});
