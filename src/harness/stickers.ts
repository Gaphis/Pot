export interface StickerChoice {
  digest:string;
  description:string;
  data:Buffer;
  valid():boolean;
  delivered():void;
}

export interface StickerProvider {
  // Presence drives the tool schema. Cooldown only changes per-turn data.
  status?(group:string):'off'|'cooldown'|'ready';
  available(group:string):boolean;
  pick(group:string,mood:string,signal:AbortSignal):Promise<StickerChoice|undefined>;
}
