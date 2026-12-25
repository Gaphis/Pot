import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { animatedPng, fingerprint, imageType, qqImageLimit } from '../../shared/media.js';
import { InputError } from '../../shared/errors.js';

export const maxStickerBytes = 8 * 1024 * 1024;
const dimensions={width:1024,height:1024,fit:'inside',withoutEnlargement:true} as const;
const maxPixels = 16_777_216;
const input = { limitInputPixels:maxPixels, failOn:'error' as const };
const formats = ['png','jpeg','webp','gif'] as const;
export type Format = typeof formats[number];
export type StoredImage = { digest:string; format:Format; data:Buffer };
export type InspectedImage = StoredImage & { pixels:string };

// Decode solely for validation and exact duplicate detection. The original file
// and filename always use the unmodified input, including animated frames.
export async function inspectSticker(bytes:Buffer,digest=fingerprint(bytes)):Promise<InspectedImage> {
  const mime=imageType(bytes);
  if (bytes.length>maxStickerBytes || !mime) throw new InputError('请上传 8 MiB 以内的 PNG、JPEG、WebP 或 GIF。');
  const {default:sharp}=await import('sharp');
  try {
    const meta=await sharp(bytes,input).metadata();
    const format=formats.find(name=>name===meta.format && 'image/'+name===mime);
    const pages=meta.pages ?? 1;
    if (!format || pages>160 || meta.width*meta.height*pages>maxPixels || animatedPng(bytes))
      throw new InputError('图片像素或帧数过多，或使用了不支持的 APNG 格式。');
    const decoder=sharp(bytes,{...input,animated:pages>1}).timeout({seconds:6});
    if (pages===1) decoder.autoOrient();
    const highDepth=meta.depth==='ushort';
    const {data,info}=await decoder.toColourspace(highDepth?'rgb16':'srgb').ensureAlpha()
      .raw({depth:highDepth?'ushort':'uchar'}).toBuffer({resolveWithObject:true});
    const layout=[info.width,info.height,info.channels,highDepth,pages];
    const timing=pages>1 ? [meta.delay,meta.loop,meta.orientation ?? 1] : null;
    const pixels=createHash('sha256').update(JSON.stringify([layout,timing])).update(data).digest('hex');
    return {digest,format,data:bytes,pixels};
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('图片无法解码、过大或动图帧数过多。');
  }
}

// Reuse the same formats as image repeats. Never transcode an in-budget
// animation to GIF. Only an oversize upload needs a transient still frame.
export async function forDelivery(image:StoredImage) {
  if (image.data.length<qqImageLimit) return image.data;
  const {default:sharp}=await import('sharp');
  const frame=await sharp(image.data,{...input,pages:1}).timeout({seconds:5})
    .autoOrient().resize(dimensions).toColourspace('srgb').png().toBuffer();
  if (frame.length>=qqImageLimit || imageType(frame)!=='image/png')
    throw new Error('Sticker exceeds QQ upload limit.');
  return frame;
}

export class StickerFiles {
  constructor(readonly folder:string) {}

  private path(digest:string,format:Format) {
    if (!/^[a-f0-9]{64}$/.test(digest) || !formats.includes(format)) throw new Error('Invalid sticker reference.');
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

  async publish(image:StoredImage,allowed:()=>boolean,commit:(install:()=>void)=>void) {
    mkdirSync(this.folder,{recursive:true,mode:0o700});
    const path=this.path(image.digest,image.format);
    if (existsSync(path)) {
      const valid=await this.read(image.digest,image.format).then(()=>true,()=>false);
      if (valid && existsSync(path)) { if (allowed()) commit(()=>{}); return; }
    }
    const tmp=path+'.'+randomUUID()+'.tmp';
    try {
      await writeFile(tmp,image.data,{flag:'wx',mode:0o600});
      // Rename and registration share one event-loop turn with deletion.
      if (!allowed()) return;
      this.path(image.digest,image.format);
      const existing=existsSync(path);
      let installed=false;
      try {
        // The index makes the final deduplication decision inside its write
        // transaction, including when two encodings finish at the same time.
        commit(()=>{ renameSync(tmp,path); installed=true; });
      } catch (error) {
        if (installed && !existing) this.remove(image.digest,image.format);
        throw error;
      }
    } finally { await rm(tmp,{force:true}); }
  }

  remove(digest:string,format:Format) {
    try { unlinkSync(this.path(digest,format)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error; }
  }
}
