import { toolModel, permitted } from '../tool-policy.js';
import { channelFor } from '../../shared/channel.js';
import { mainTools } from '../main-tools.js';
import { turnCapabilities } from './capabilities.js';
import { ruleFor } from '../repeat-settings.js';
import type { DrawAccess } from '../commands.js';
import type { Config,Message } from '../contracts.js';
import type { DrawingQueues } from '../drawings.js';
import type { HarnessPorts } from '../ports.js';

// Describe the live configuration, not the arguments of a hypothetical tool
// call. Never probe an endpoint, read chat history or serialize configuration.
export function toolStatus(message:Message,config:Config,ports:HarnessPorts,
    drawings:DrawingQueues,access?:DrawAccess) {
  const {groupId}=message;
  const channel=channelFor(groupId);
  const group=channel.scopeKind==='group';
  const registry=ports.tools??mainTools;
  const supported=ports.models.mainToolsSupported!==false;
  const tools=supported ? registry.publicTools(config.tools,groupId,toolModel(ports.models)) : [];
  const enabled=(name:string)=>tools.some(tool=>tool.name===name);
  const caps=turnCapabilities([message],true,config.tools,ports,drawings);
  const rows=new Map<string,string[]>();
  function add(status:string,label:string) {
    const list=rows.get(status)??[];
    list.push(label);
    rows.set(status,list);
  }
  const ready=(ok:boolean)=>ok?'可用':'暂不可用';
  const media=(kind:'image'|'audio'|'document')=>ports.canSendMedia?.(kind)!==false;
  const profile=group && !!caps.profileEnabled && enabled('recall_memory');
  const mainReady=ports.models.ready && ports.models.roleReady('main');
  const gateReady=ports.models.roleReady('interest');
  const chatReady=mainReady && (gateReady || channel.scopeKind==='private');
  if (mainReady && !gateReady && channel.scopeKind==='private') {
    add('仅简单文字','聊天');
    add('暂不可用','兴趣门控');
  } else add(ready(chatReady),'聊天');
  if (channel.repeat && ruleFor(config.repeat,groupId).enabled) add('可用','自动复读');
  for (const [name,label] of [['image','图片识别'],['audio','语音转写']] as const) {
    const available=ports.inputReady?.(name);
    if (available!==undefined) add(ready(available),label);
  }
  if (!supported) add('暂不可用','主模型工具（当前模型不支持工具调用）');
  for (const {name,title} of tools) {
    let ok:boolean|undefined;
    switch(name) {
      case 'task_control': if (!ports.ledger) continue;ok=true;break;
      case 'delegate_task': {
        const types=ports.taskTypes?.filter(t=>permitted(config.tools,groupId,'task.'+t.id,toolModel(ports.models)) &&
          permitted(config.tools,groupId,'task.'+t.id,toolModel(ports.models,'task')));
        if (!types?.length) continue;
        add(ready(chatReady && ports.models.roleReady('task') &&
          permitted(config.tools,groupId,name,toolModel(ports.models,'task'))),title+'（'+types.map(t=>t.id).join('、')+'）');
        continue;
      }
      case 'inspect_image':
        if (caps.detailEnabled) {add('需图片',title);continue;}
        ok=false;break;
      case 'reply_voice':
        if (!channel.voice) continue;
        ok=media('audio') && !!ports.voice && ports.voice.available?.()!==false;break;
      case 'reply_mention': if (!group || !/^(?:qq|ob11):/.test(groupId)) continue;ok=true;break;
      case 'draw':
        if (!media('image') || !caps.drawEnabled) ok=false;
        else if (drawings.defaultModel && !access?.registered()) { add('需授权',title);continue; }
        else ok=true;
        break;
      case 'reply_sticker': ok=media('image') && !!ports.stickers?.available(groupId);break;
      case 'web_research': {
        const research=!!ports.research && ports.researchInChat!==false;
        ok=!!caps.researchEnabled;
        if (!ok && research && ports.researchAvailable?.(true)) {add('仅直链',title);continue;}
        break;
      }
      case 'parse_share_card':ok=!!ports.readCard && ports.cardAvailable?.()!==false && ports.researchAvailable?.(true)!==false;break;
      case 'document_read':
        if (ports.documents?.canRead) {add('需附件',title);continue;}
        ok=false;break;
      case 'document_create':
        if (ports.documents && (!enabled('document_send') || !media('document'))) {add('仅暂存',title);continue;}
        ok=!!ports.documents;break;
      case 'document_send':ok=!!ports.documents && media('document');break;
      case 'group_recap': if (!group) continue;ok=!!caps.historyEnabled;break;
      case 'verify_public': if (!caps.researchEnabled && !ports.taskTypes?.some(t=>t.publicLookup)) continue;
        add('需明确外查请求',title);continue;
      case 'group_activity': if (!group || !ports.activities) continue;add('需管理台创建',title);continue;
      case 'forward_read': if (!groupId.startsWith('ob11:'))continue;add('需转发记录',title);continue;
      case 'topic_summary': if (!group) continue;ok=!!caps.topicEnabled;break;
      case 'history_exact':case 'history_fuzzy':
        if (!group) continue;
        ok=!!(name==='history_exact'?caps.historyEnabled:caps.fuzzyEnabled);break;
      case 'profile_read':case 'profile_lookup':
        if (!group) continue;
        ok=!!profile && !!(name==='profile_read'?ports.profiles?.prepareRead:ports.profiles?.lookup);break;
      case 'recall_memory':ok=!!caps.ragEnabled;break;
      default:
        if (name.startsWith('schedule_')) {
          if (name!=='schedule_create' && !enabled('schedule_list')) continue;
          ok=!!caps.scheduleEnabled;
        }
    }
    add(ok===undefined?'按场景启用':ok && !chatReady?'待模型恢复':ready(ok),title);
  }
  return ['当前会话 · 功能状态',...[...rows].map(([status,names])=>'【'+status+'】'+names.join('、')),
    '根据当前会话权限和本地状态显示，未探测外部服务。'].join('\n');
}
