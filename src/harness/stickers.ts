export interface StickerChoice {
  digest:string;
  description:string;
  data:Buffer;
  valid():boolean;
  delivered():void;
}

export interface StickerProvider {
  available(group:string):boolean;
  pick(group:string,mood:string,signal:AbortSignal):Promise<StickerChoice|undefined>;
}
