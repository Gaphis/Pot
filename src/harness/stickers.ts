export interface StickerChoice {
  digest:string;
  description:string;
  data:Buffer;
  valid():boolean;
  delivered():void;
}

export interface StickerProvider {
  available(group:string):boolean;
  moods?(group:string):string[];
  record?(event:'offered'|'selected'|'matched'|'delivered'):void;
  pick(group:string,mood:string,signal:AbortSignal):Promise<StickerChoice|undefined>;
}
