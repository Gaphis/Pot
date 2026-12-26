import https from 'node:https';
import { imageLimit, imageType } from '../../shared/media.js';
import { qqAgent } from '../../network/qq.js';
import { inputBytes,type DocumentSource } from '../../shared/documents.js';

import type { ImageSource as QQImage } from '../../shared/channel.js';
export type { ImageSource as QQImage } from '../../shared/channel.js';

export function imageUrl(input: string) {
  if (!input || input.length > 8192) throw new Error('IMAGE_URL');
  const url = new URL(input.startsWith('//') ? 'https:' + input : input);
  const allowed = ['qq.com', 'qq.com.cn', 'qpic.cn', 'qlogo.cn'].some(suffix => url.hostname.endsWith('.' + suffix));
  if (!allowed || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) {
    throw new Error('IMAGE_URL');
  }
  return url;
}

// Use the same explicit proxy policy as QQ. Neither bot tokens nor cookies go to the CDN.
export async function downloadImage(source: QQImage, signal: AbortSignal) {
  const bytes=await download(source,signal,imageLimit);
  if (!imageType(bytes)) throw new Error('IMAGE_FORMAT');
  return bytes;
}

export function downloadDocument(source:DocumentSource,signal:AbortSignal) {
  return download(source,signal,inputBytes);
}

async function download(source:QQImage,signal:AbortSignal,limit:number) {
  if ((source.size ?? 0) > limit) throw new Error('IMAGE_SIZE');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  let url = imageUrl(source.url);
  for (let redirect = 0; redirect <= 2; redirect++) {
    deadline.throwIfAborted();
    const current = url;
    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = https.get(current, { agent: qqAgent(current.href), signal: deadline,
        headers: { 'Accept-Encoding': 'identity' } }, resolve);
      req.on('error', reject);
    });
    if (res.headers.location && [301, 302, 303, 307, 308].includes(res.statusCode ?? 0)) {
      res.destroy();
      url = imageUrl(new URL(res.headers.location, current).href);
      continue;
    }
    if (res.statusCode !== 200 || Number(res.headers['content-length']) > limit) {
      res.destroy();
      throw new Error('IMAGE_HTTP');
    }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of res) {
      size += chunk.length;
      if (size > limit) throw new Error('IMAGE_SIZE');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks,size);
  }
  throw new Error('IMAGE_REDIRECT');
}
