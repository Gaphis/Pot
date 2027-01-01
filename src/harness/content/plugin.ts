import type { z } from 'zod';
import type { ModelRouter } from '../models.js';
import type { Recognition,RecognitionContext } from '../recognition.js';
import type { DetailQuery,Finding } from '../image-query.js';
import type { InputFormat } from '../../shared/documents.js';
import type { PageFetch } from '../../shared/web-contract.js';
import type { AudioAnalysisProvider } from '../../shared/audio.js';

export type VisionModels=Pick<ModelRouter,'visionSession'|'visionFor'|'describeImage'|'inspectImage'|'inspectAlbum'>;
export type SpeechModels=Pick<ModelRouter,'transcribe'>;
export type ContentModels=VisionModels & SpeechModels & Pick<ModelRouter,'ready'|'roleReady'|'agentModels'>;
export type ImageSource = {digest:string; read:()=>Promise<Buffer>};
export type PublicCard={site:string;url:string;title?:string;author?:string;description?:string;durationSeconds?:number};
export type Senders=Record<'image'|'audio'|'document',(data:Buffer,signal:AbortSignal)=>Promise<Buffer>>;
export type Capabilities=Partial<Resolvers> & {
  send?:Partial<Senders>;
  retryImage?:import('../../shared/channel.js').PreparedMedia['retryImage'];
  close?():void|Promise<void>;
};
export interface Resolvers {
  image:{
    ready():boolean;
    session?(scope:string):string|undefined;
    describe(source:ImageSource,signal:AbortSignal,context:RecognitionContext,group?:string):
      Promise<Recognition & {samples?:number}>;
  };
  detail:{
    ready():boolean;
    reviewGeneration?():object|undefined;
    reviewSticker?(source:ImageSource,signal:AbortSignal,scope:string):Promise<import('../recognition.js').StickerReview>;
    inspect(images:ImageSource[],query:DetailQuery,signal:AbortSignal,scope:string):Promise<Finding[]>;
  };
  document:(bytes:Buffer,format:InputFormat,signal:AbortSignal,page?:number)=>Promise<{text:string;truncated:boolean}>;
  card:(url:string,fetch:PageFetch,signal:AbortSignal)=>Promise<PublicCard|undefined>;
  audio:AudioAnalysisProvider;
}
export type Services={models?:ContentModels};
export type NumericOptions=Record<string,{label:string;min:number;max:number;initial:number}>;
export type ContentPlugin={
  controls?:NumericOptions;
  id:string;
  create(options:unknown,services:Services):Capabilities;
};

// Factories receive validated private options once. Only the resolved operation
// is exposed to the host. No request can select a module, URL or file path.
export function definePlugin<T>(id:string,schema:z.ZodType<T>,
    create:(settings:T,services:Services)=>Capabilities,controls?:NumericOptions):ContentPlugin {
  return {id,controls,create:(raw,services)=>create(schema.parse(raw),services)};
}
