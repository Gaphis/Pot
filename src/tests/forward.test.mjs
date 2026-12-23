import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translate } from '../../bin/plugin/qq/gateway.js';
import { safeText } from '../../bin/plugin/qq/transcript.js';
import { loadConfig } from '../../bin/harness/config.js';
import { buildContext } from '../../bin/harness/agents.js';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { messageSchema } from '../../bin/harness/contracts.js';

const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
const url='https://multimedia.nt.qq.com.cn/download?appid=1&fileid=img&rkey=test-secret&spec=0';
function group(content,extra={}) {
  return translate('123','GROUP_MESSAGE_CREATE',{
    id:'original',author:{member_openid:'author',username:'original sender'},group_openid:'room',
    timestamp:'2026-12-20T16:03:11+08:00',content,...extra,
  });
}

// Shape of the observed 8-entry envelope, with no real names, messages or URLs.
function bundle() {
  const children={'1':21,'1.4':6,'1.15':5};
  const replies=['1.4.2','1.5','1.7','1.12','1.15.1','1.18'];
  const files=['1.4.1','1.11','1.13','5'];
  const lines=['[群聊的聊天记录]'];
  function add(path,n,depth,quote=false) {
    const pad='    '.repeat(depth);
    lines.push(depth? '    '.repeat(depth-1)+'--- 第'+n+'条 ---':'=== 消息 '+n+' ===');
    lines.push(pad+'[消息内容] '+(children[path]?'[群聊的聊天记录]':'nested @bot '+path));
    if(!quote) lines.push(pad+'[发送者] forwarded');
    if(quote) lines.push(pad+'[消息类型] 引用消息');
    if(children[path]) lines.push(pad+'[消息类型] 合并转发消息');
    if(files.includes(path)) lines.push(pad+'[附件1] 类型:'+(path==='5'?'图片':'动图')+' 文件名:x.jpg 尺寸:252x240 大小:1.0MB URL:'+url);
    if(children[path]||replies.includes(path)) lines.push(pad+'[关联消息]');
    if(replies.includes(path))add(path+'.1',1,depth+1,true);
    for(let i=1;i<=children[path];i++)add(path+'.'+i,i,depth+1);
  }
  for(let i=1;i<=8;i++)add(String(i),i,0);
  return lines.join('\n');
}

test('nested transcript maps the full four-level shape without triggering quoted mentions or retaining signed links',()=>{
  const {message:raw,images,sender}=group(bundle());
  const message=messageSchema.parse(raw);
  assert.equal(message.mentionedBot,false);
  assert.equal(message.explicit,false);
  assert.equal(message.userId,'author');
  assert.equal(sender.username,'original sender');
  assert.equal(message.embedded.length,46);
  assert.equal(message.embedded.filter(r=>r.sender).length,40);
  assert.equal(message.embedded.filter(r=>r.kind==='quote').length,6);
  assert.equal(message.embedded.filter(r=>r.kind==='forward').length,3);
  assert.equal(message.embedded.at(-1).path,'8');
  assert.equal(message.embedded.find(r=>r.path==='1.4.2.1').kind,'quote');
  assert.equal(message.clipped,undefined);
  assert.deepEqual(message.attachments.map(a=>a.path),['1.4.1','1.11','1.13','5']);
  assert.equal(images.length,4);
  assert.ok(images.every(img=>img.url===url));
  const gateHistory=new GateHistory();
  gateHistory.append(message);
  message.attachments[0].description='sample observation';
  gateHistory.refresh(message);
  const context={kind:'batch',gateHistory,triggers:[message]};
  const gate=buildContext(config,'interest',context,96);
  const main=buildContext(config,'main',context,256);
  assert.equal(JSON.parse(gate.content).messages[0].embedded.length,46);
  assert.equal(JSON.parse(gate.content).messages[0].attachments[0].path,'1.4.1');
  for(const data of [gate,main]) {
    assert.doesNotMatch(data.content,/rkey|fileid|test-secret|multimedia\.nt/);
    assert.match(data.content,/sample observation/);
  }
  assert.ok(main.content.length<=config.maxContextChars);
  const small=buildContext({...config,maxContextChars:1100},'main',context,256);
  assert.equal(JSON.parse(small.content).triggers[0].clipped,true);
});

test('structured 102 and 103 elements retain text and quote nesting even with an empty envelope',()=>{
  const {message}=group(' ',{message_type:102,msg_elements:[{content:'one',msg_elements:[
    {message_type:103,content:'quote',mentions:[{is_you:true}],attachments:[{content_type:'image/png',url}]}
  ]},{content:'two'}]});
  assert.deepEqual(message.embedded.map(r=>[r.path,r.kind,r.text]),
    [['1','message','one'],['1.1','quote','quote'],['2','message','two']]);
  assert.equal(message.mentionedBot,false);
  assert.equal(message.attachments[0].path,'1.1');
  assert.equal(message.attachments[0].quoted,true);
  const reply=group('opinion',{message_type:103,msg_elements:[{content:'quoted '+url}]});
  assert.equal(reply.message.text,'opinion');
  assert.equal(reply.message.embedded[0].kind,'quote');
  assert.doesNotMatch(JSON.stringify(reply.message),/test-secret/);
  const empty=group(' ',{message_type:103,msg_elements:[{content:'parent'}]});
  assert.equal(empty.message.embedded[0].text,'parent');
});

test('text only attachment-shaped data cannot select arbitrary download destinations',()=>{
  for (const host of ['localhost','127.0.0.1','api.bot.qq.com','external.invalid','multimedia.nt.qq.com.cn.attacker.invalid']){
    const {images,message}=group(bundle().replaceAll('multimedia.nt.qq.com.cn',host));
    assert.equal(images.length,0);
    assert.doesNotMatch(JSON.stringify(message),/test-secret/);
  }
  assert.equal(group('plain '+url).images.length,0);
  assert.equal(safeText('https://example.org/?page=5'),'https://example.org/?page=5');
  assert.doesNotMatch(safeText('s https://gchat.qpic.cn/?RKEY=hidden auth_token=hidden'),/hidden/);
});

test('an attachment-only transcript has no outer author text and preserves each picture',()=>{
  const raw=['[群聊的聊天记录]', '=== 消息 1 ===','[发送者] forwarded',
    '[附件1] 类型:图片 文件名:a.png 尺寸:600x800 URL:'+url,
    '=== 消息 2 ===','[发送者] forwarded',
    '[附件1] 类型:图片 文件名:b.png 尺寸:800x600 URL:'+url.replace('img','img2')].join('\n');
  const {message,images}=group(raw);
  assert.equal(message.text,'〔合并转发〕');
  assert.equal(images.length,2);
  assert.deepEqual(message.embedded.map(row=>[row.path,row.text]),[['1',''],['2','']]);
  assert.deepEqual(message.attachments.map(a=>a.path),['1','2']);
  assert.doesNotMatch(JSON.stringify(message),/test-secret|文件名|rkey/);
  assert.equal(group('普通文本 [附件1] 类型:图片').message.embedded,undefined);
});

test('pathological depth and record count are bounded and signaled',()=>{
  const text='[群聊的聊天记录]\n'+Array.from({length:135},(_,i)=>'=== 消息 '+(i+1)+' ===\n[消息内容] body').join('\n');
  const {message}=group(text);
  assert.equal(message.embedded.length,128);
  assert.equal(message.clipped,true);
  let element={content:'deep'};
  for(let i=0;i<9;i++) element={content:'node',msg_elements:[element]};
  const {message:deep}=group('',{message_type:102,msg_elements:[element]});
  assert.equal(deep.embedded.length,4);
  assert.equal(deep.clipped,true);
});
