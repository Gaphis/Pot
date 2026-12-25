import { z } from 'zod';
import { InputError } from '../../shared/errors.js';
import { maxStickerBytes } from '../../harness/stickers/files.js';
import type { StickerLibrary } from '../../harness/stickers/library.js';

const digest=z.string().regex(/^[0-9a-f]{64}$/);
const scope=z.union([z.literal('global'),digest]);
const target=z.strictObject({scope,digest});
const tags=z.string().trim().min(1).max(240).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const page=z.strictObject({scope,query:z.string().trim().max(48).default(''),offset:z.int().nonnegative().default(0)});
const edit=target.extend({tags,favorite:z.boolean(),enabled:z.boolean()});
const upload=z.strictObject({tags,data:z.string().max(Math.ceil(maxStickerBytes/3)*4).base64()});

export class StickerControl {
  constructor(private readonly library:StickerLibrary,private readonly groups:()=>{key:string}[]) {}

  private check(key:string) {
    if (key!=='global' && !this.groups().some(group=>group.key===key))
      throw new InputError('该群当前未授权读取。');
  }

  list(body:unknown) {
    const {scope,query,offset}=page.parse(body);
    this.check(scope);
    return this.library.list(scope,query,offset);
  }

  async preview(key:string,id:string) {
    this.check(key);
    const result=await this.library.preview(key,id).catch(()=>undefined);
    this.check(key);
    return result;
  }

  readonly actions={
    'sticker-import': async (body:unknown)=>{
      const {tags,data}=upload.parse(body);
      await this.library.upload(Buffer.from(data,'base64'),tags);
    },
    'sticker-update': (body:unknown)=>{
      const {scope,digest,tags,favorite,enabled}=edit.parse(body);
      this.check(scope);
      this.library.update(scope,digest,tags,favorite,enabled);
    },
    'sticker-delete': (body:unknown)=>{
      const {scope,digest}=target.extend({confirmed:z.literal(true)}).parse(body);
      this.check(scope);
      this.library.delete(scope,digest);
    },
  };
}
