import type { Model } from '@earendil-works/pi-ai';
import { visionAdapters } from '../../../content/vision-adapters.js';
import { BridgeError,type Completion } from '../../../../bridge/protocol.js';
import { imageLimit,readImage } from '../../../../bridge/image-file.js';

const adapters=new Map(visionAdapters.map(adapter=>[adapter.id,adapter]));
const defaults=visionAdapters.filter(adapter=>adapter.default);
if (adapters.size!==visionAdapters.length || defaults.length>1) throw Error('Duplicate image adapter.');

export async function encodeImages(request:Completion,model:Model<string>,native:boolean,
    root:string|undefined,signal:AbortSignal) {
  const current=request.messages[0];
  const adapter=request.imagePlugin ? adapters.get(request.imagePlugin) : defaults[0];
  if (!root || !request.imageSha256 || !adapter?.supports(model,native) || !model.input.includes('image') ||
      request.messages.length!==1 || current?.role!=='user')
    throw new BridgeError('IMAGE_DISABLED','Image processing requires an isolated recognition request.');
  const ids=Array.isArray(request.imageSha256) ? request.imageSha256 : [request.imageSha256];
  const files=[];
  let total=0;
  for (const digest of ids) {
    signal.throwIfAborted();
    const file=await readImage(root,digest,request.captionId);
    total+=file.bytes.length;
    if (total>imageLimit) throw new BridgeError('IMAGE_LIMIT','Image batch too large.');
    files.push(file);
  }
  signal.throwIfAborted();
  return adapter.encode({files,previewEdge:request.previewEdge,region:request.region,provider:model.provider,role:request.role,text:current.content,signal});
}
