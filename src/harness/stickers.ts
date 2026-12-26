export interface StickerChoice {
  digest:string;
  description:string;
  data:Buffer;
  valid():boolean;
  delivered():void;
}

export interface RepeatedImage {id:string;digest:string}

export interface StickerProvider {
  available(group:string):boolean;
  repeated?(group:string,id:string,bytes:Buffer,previous:readonly RepeatedImage[]):void;
  moods?(group:string):string[];
  record?(event:'offered'|'selected'|'matched'|'delivered'):void;
  pick(group:string,mood:string,signal:AbortSignal):Promise<StickerChoice|undefined>;
}
