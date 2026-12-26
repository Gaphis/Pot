import { z } from 'zod';
import type { Message, Reply } from '../../shared/channel.js';
import { attachmentName,attachmentSize,inputFormat,validDocument,type DocumentSource } from '../../shared/documents.js';
import { imageUrl } from '../qq/images.js';

export const account = z.string().regex(/^[1-9]\d*$/).refine(id => Number.isSafeInteger(Number(id)));
export const settings = z.strictObject({
  url: z.url().refine(value => {
    const url = new URL(value);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    return (url.protocol === 'wss:' || (local && url.protocol === 'ws:'))
      && !url.username && !url.password && !url.search && !url.hash;
  }),
  selfId: account,
  groups: z.array(account),
  friends: z.array(account),
}).refine(c => c.groups.length + c.friends.length > 0);
export type Settings = z.infer<typeof settings>;

const id = z.union([z.int(), z.string().regex(/^-?\d{1,20}$/)]).transform(String);
const segments = z.array(z.object({
  type: z.string(), data: z.record(z.string(), z.unknown()),
})).max(256);
const event = z.object({
  post_type: z.literal('message'),
  message_type: z.enum(['group', 'private']),
  sub_type: z.string().optional(),
  time: z.int().nonnegative(), self_id: id, message_id: id, user_id: id, group_id: id.optional(),
  message: z.union([segments, z.string()]),
});

function allowed(config: Settings, kind: string, peer: string) {
  if (kind === 'group') return config.groups.includes(peer);
  return kind === 'private' && config.friends.includes(peer);
}

const recallEvent=z.object({
  post_type:z.literal('notice'), notice_type:z.enum(['group_recall','friend_recall']),
  self_id:id, user_id:id, message_id:id, group_id:id.optional(),
});

export function decodeRecall(config:Settings,frame:unknown) {
  const notice=recallEvent.safeParse(frame).data;
  if (!notice || notice.self_id!==config.selfId) return;
  const group=notice.notice_type==='group_recall';
  const kind=group ? 'group' : 'private';
  const peer=group ? notice.group_id : notice.user_id;
  if (!peer || !allowed(config,kind,peer)) return;
  return {groupId:['ob11',config.selfId,kind,peer].join(':'),messageId:notice.message_id,userId:notice.user_id};
}

export function decode(config: Settings, frame: unknown,documents?:DocumentSource[]): Message | undefined {
  const parsed = event.safeParse(frame);
  if (!parsed.success) return;
  const m = parsed.data;
  const direct = m.message_type === 'private';
  const peer = direct ? m.user_id : m.group_id;
  if (m.self_id !== config.selfId || !peer || !allowed(config, m.message_type, peer)) return;
  if (direct && m.sub_type !== 'friend') return;
  if (m.sub_type === 'anonymous' || m.sub_type === 'notice') return;

  // Structured segments prevent plain text from impersonating @, replies or files.
  const result: Message = {
    id: m.message_id, groupId: ['ob11', m.self_id, m.message_type, peer].join(':'),
    userId: m.user_id, isSelf: m.self_id === m.user_id, timestamp: m.time * 1000,
    scopeKind:direct ? 'private' : 'group', explicit: direct, mentionedBot: false, text: '', attachments: [],
  };
  if (typeof m.message === 'string') {
    if (m.message.includes('[CQ:')) return;
    result.text = m.message;
  } else {
    for (const [index, { type, data }] of m.message.entries()) {
      if (type === 'text' && typeof data.text === 'string') result.text += data.text;
      if (type === 'at' && String(data.qq) === config.selfId) result.mentionedBot = true;
      if (type === 'reply') {
        const ref = id.safeParse(data.id);
        if (ref.success) result.replyToId = ref.data;
      }
      if (['image', 'record', 'audio', 'video', 'file', 'forward', 'face', 'sticker'].includes(type) && result.attachments.length < 32) {
        result.attachments.push({ id: m.message_id + '.' + index, kind: type });
        if (type==='file' && documents && typeof data.url==='string') {
          const format=inputFormat(attachmentName(data.name,data.file_name,data.file),'file');
          if (format) {
            try {
              documents.push({id:m.message_id+'.'+index,format,url:imageUrl(data.url).href,
                size:attachmentSize(data.size,data.file_size)});
            } catch { /* Never accept local protocol paths or arbitrary URLs. */ }
          }
        }
      }
    }
  }
  if (!result.text.trim() && !result.attachments.length) {
    if (!result.mentionedBot) return;
    result.text = '@';
  }
  return result;
}

export function encode(config: Settings, reply: Reply) {
  const [prefix, self, kind, peer, ...extra] = reply.groupId.split(':');
  if (prefix !== 'ob11' || self !== config.selfId || !kind || !peer || extra.length ||
      !allowed(config, kind, peer)) throw new Error('Unexpected OneBot destination');
  const text = reply.segments.filter(s => s.type === 'text').map(s => s.text).join('\n');
  const file=reply.segments.find(s=>s.type==='document');
  if (file) {
    if (reply.proactive || reply.segments.length!==1 || !validDocument(file)) throw Error('Invalid document');
    return {
      action:kind==='group' ? 'upload_group_file' : 'upload_private_file',
      params:{[kind==='group'?'group_id':'user_id']:Number(peer),name:file.name,file:'base64://'+file.data.toString('base64')},
    };
  }
  const images=reply.segments.filter(s=>s.type==='image');
  if (images.length>1 || (!text.trim() && !images.length) || reply.segments.some(s=>s.type==='asset'||s.type==='voice')) {
    throw new Error('Expected text or one image');
  }
  const group = kind === 'group';
  return {
    action: group ? 'send_group_msg' : 'send_private_msg',
    params: {
      [group ? 'group_id' : 'user_id']: Number(peer),
      message: [
        ...(reply.proactive ? [] : [{ type: 'reply', data: { id: reply.replyToId } }]),
        ...(text.trim() ? [{ type: 'text', data: { text } }] : []),
        ...images.map(({data})=>({type:'image',data:{file:'base64://'+data.toString('base64')}})),
      ],
    },
  };
}
