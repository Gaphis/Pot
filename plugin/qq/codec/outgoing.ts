import { BridgeError, ImageUploadRejected } from '../../../shared/errors.js';
import { imageType, qqImageLimit } from '../../../shared/media.js';
import type { Reply } from '../../../shared/channel.js';
import { silk } from '../voice.js';
import { planContent } from './encode.js';
import type { Json, MaterialBatch, Materials, MaterialUpload } from './materials.js';

interface EncoderContext {
  media:NonNullable<Reply['preparedMedia']> & {audio?:(data:Buffer,signal:AbortSignal)=>Promise<Buffer>};
  signal:AbortSignal;
  check:()=>void;
  member:(target:'sender'|'mentioned')=>string;
  materials:Materials;
  put:MaterialUpload;
  upload:(body:Json)=>Promise<Json>;
  post:(path:string,body:Json,signal:AbortSignal)=>Promise<Json>;
  rejected:(error:unknown)=>boolean;
  imageRejected?:(group:string, original:string, replacement?:string)=>void;
}

type MediaPlan = Extract<ReturnType<typeof planContent>, {type:'image'|'voice'|'document'}>;

async function uploadMedia(plan:MediaPlan,reply:Reply,io:EncoderContext) {
  const bytes=plan.type==='voice' && io.media.audio ? await io.media.audio(plan.data,io.signal) : plan.data;
  if (plan.type==='voice' && !silk(bytes).equals(bytes))
    throw new BridgeError('QQ_VOICE_FORMAT','Expected canonical Tencent SILK.');
  const upload=async(file_name:string,data:Buffer)=>{
    io.check();
    const file=await io.upload({
      file_type:plan.type==='document'?4:plan.type==='voice'?3:1,
      srv_send_msg:false,file_name,file_data:data.toString('base64'),
    });
    if (typeof file.file_info!=='string'||!file.file_info) throw new BridgeError('QQ_UPLOAD','Missing media receipt.');
    return {file_info:file.file_info};
  };
  if (plan.type!=='image') {
    try { return await upload(plan.type==='document' ? plan.name : 'voice.silk',bytes); }
    catch {
      io.check();
      // Only /files is safe to fall back from. /messages is never retried.
      if (plan.type==='document') throw new BridgeError('DOCUMENT_UPLOAD','Document upload failed.');
      throw new BridgeError('QQ_VOICE_UPLOAD','QQ voice upload failed.');
    }
  }

  const mime=imageType(bytes);
  if (bytes.length>=qqImageLimit || !mime ||
      (!reply.repeat && !plan.sticker && !['image/png','image/jpeg'].includes(mime))) {
    throw new BridgeError('QQ_IMAGE_SIZE','Expected a PNG or JPEG under 5 MiB.');
  }
  const prefix=reply.repeat?'repeat.':plan.sticker?'sticker.':'drawing.';
  try {
    return await upload(prefix+(mime==='image/jpeg'?'jpg':mime.slice(6)),bytes);
  } catch (error) {
    if (!io.rejected(error)) throw error;
    io.check();
    const copy=await io.media.retryImage?.(bytes,io.signal).catch(()=>undefined);
    io.check();
    const type=copy && imageType(copy);
    io.imageRejected?.(reply.groupId,mime,type);
    if (!copy || !type || copy.length>=qqImageLimit || copy.equals(bytes)) throw new ImageUploadRejected();
    try { return await upload(prefix+type.slice(6),copy); }
    catch (retry) {
      if (io.rejected(retry)) throw new ImageUploadRejected();
      throw retry;
    }
  }
}

export async function encodeContent(reply:Reply,io:EncoderContext):Promise<{body:Json;materials?:MaterialBatch}> {
  io.check();
  const plan=planContent(reply,io.member);
  if (plan.type==='text') return {body:{msg_type:0,content:plan.content}};
  if (plan.type==='card') return {body:{msg_type:2,markdown:{content:plan.content}}};
  if (plan.type==='markdown') {
    const signal=AbortSignal.any([io.signal,AbortSignal.timeout(60000)]);
    const check=()=>{io.check();signal.throwIfAborted();};
    const materials=await io.materials.render(reply.groupId,plan.images,{
      signal,check,put:io.put,post:(path,payload)=>io.post(path,payload,signal),
    });
    check();
    return {body:{msg_type:2,markdown:{content:plan.render(materials.items)}},materials};
  }
  const media=await uploadMedia(plan,reply,io);
  return {body:{msg_type:7,media,...(plan.type==='image' && plan.content.trim() && {content:plan.content})}};
}
