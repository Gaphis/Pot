import type { Model } from '@earendil-works/pi-ai';
import { drawingAdapters } from '../../../providers/drawing-catalog.js';
import { BridgeError,piTargetFor,type DrawParams } from '../../../../bridge/protocol.js';
import type { Runtime } from './provider-plugin.js';

export function drawingAdapter(model:Model<string>) {
  const matching=drawingAdapters.filter(adapter=>adapter.supports(model));
  return matching.length===1 ? matching[0] : undefined;
}

export async function drawImage(pi:Runtime,dir:string,request:DrawParams,signal:AbortSignal) {
  const target=piTargetFor(pi.selection,'draw');
  const model=pi.runtime.getModel(target.provider,target.model);
  const adapter=model && drawingAdapter(model);
  if (!adapter || !target.ready || !target.imageGeneration || target.model!==request.model)
    throw new BridgeError('DRAW_DISABLED','Pi drawing unavailable.');
  return adapter.draw(pi,dir,request,signal);
}
