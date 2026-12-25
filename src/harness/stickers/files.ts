import { randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fingerprint, imageType } from '../../shared/media.js';
import { InputError } from '../../shared/errors.js';

export const maxStickerBytes = 8 * 1024 * 1024;
const maxPixels = 16_777_216;
const input = { limitInputPixels:maxPixels, failOn:'error' as const };
export type Format = 'png' | 'webp';
export type StoredImage = { digest:string; format:Format; data:Buffer };

// Canonical RGBA removes names, EXIF and source container differences. Keep
// animations intact: matching first frames alone must never merge two GIFs.
export async function normalizeSticker(bytes:Buffer):Promise<StoredImage> {
  if (bytes.length>maxStickerBytes || !imageType(bytes)) throw new InputError('请上传 8 MiB 以内的 PNG、JPEG、WebP 或 GIF。');
  const {default:sharp}=await import('sharp');
  try {
    const meta=await sharp(bytes,input).metadata();
    const pages=meta.pages ?? 1;
    if (!['png','jpeg','gif','webp'].includes(meta.format) || pages>160 ||
        meta.width*meta.height*pages>maxPixels || (meta.format==='png' && bytes.includes('acTL')))
      throw new Error('Unsupported image.');
    const animated=pages>1;
    const image=sharp(bytes,{...input,animated}).timeout({seconds:6});
    if (!animated) image.autoOrient();
    image.resize({width:1024,height:1024,fit:'inside',withoutEnlargement:true}).toColourspace('srgb').ensureAlpha();
    const format=animated ? 'webp' : 'png';
    const data=animated ? await image.webp({lossless:true,effort:2}).toBuffer()
      : await image.png({compressionLevel:7,adaptiveFiltering:false}).toBuffer();
    if (data.length>maxStickerBytes || imageType(data)!=='image/'+format) throw new Error('Image too large.');
    return {digest:fingerprint(data),format,data};
  } catch { throw new InputError('图片无法解码、过大或动图帧数过多。'); }
}

// Transport bytes are transient. Only the normalized source is persisted.
export async function forDelivery(image:StoredImage) {
  if (image.format==='png') return image.data;
  const {default:sharp}=await import('sharp');
  const gif=await sharp(image.data,{...input,animated:true}).timeout({seconds:5}).gif({effort:2}).toBuffer();
  if (gif.length<5*1024*1024) return gif;
  return sharp(image.data,input).png().toBuffer();
}

export class StickerFiles {
  constructor(readonly folder:string) {}

  private path(digest:string,format:Format) {
    if (!/^[a-f0-9]{64}$/.test(digest) || !['png','webp'].includes(format)) throw new Error('Invalid sticker reference.');
    if (!lstatSync(this.folder).isDirectory()) throw new Error('Invalid sticker directory.');
    return join(this.folder,digest+'.'+format);
  }

  async read(digest:string,format:Format):Promise<StoredImage> {
    const path=this.path(digest,format);
    if (!lstatSync(path).isFile()) throw new Error('Unsafe sticker file.');
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const stat=await file.stat();
      if (!stat.isFile() || stat.size>maxStickerBytes) throw new Error('Invalid sticker file.');
      const data=await file.readFile();
      if (fingerprint(data)!==digest || imageType(data)!=='image/'+format) throw new Error('Sticker checksum mismatch.');
      return {digest,format,data};
    } finally { await file.close(); }
  }

  async publish(image:StoredImage,allowed:()=>boolean,commit:()=>void) {
    mkdirSync(this.folder,{recursive:true,mode:0o700});
    const path=this.path(image.digest,image.format);
    if (existsSync(path)) {
      const valid=await this.read(image.digest,image.format).then(()=>true,()=>false);
      if (valid && existsSync(path)) { if (allowed()) commit(); return; }
    }
    const tmp=path+'.'+randomUUID()+'.tmp';
    try {
      await writeFile(tmp,image.data,{flag:'wx',mode:0o600});
      // Rename and registration share one event-loop turn with deletion.
      if (!allowed()) return;
      this.path(image.digest,image.format);
      const existing=existsSync(path);
      renameSync(tmp,path);
      try { commit(); }
      catch (error) { if (!existing) this.remove(image.digest,image.format); throw error; }
    } finally { await rm(tmp,{force:true}); }
  }

  remove(digest:string,format:Format) {
    try { unlinkSync(this.path(digest,format)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error; }
  }
}
