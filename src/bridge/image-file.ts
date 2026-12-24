import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { BridgeError, mediaMaxAge } from './protocol.js';

export const imageLimit = 32 * 1024 * 1024;
export const fingerprint = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// QQ sometimes labels images with a generic MIME. Do not trust filenames or extensions.
export function imageType(bytes: Buffer) {
  if (bytes.length < 12 || bytes.length > imageLimit) return;
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

// A bridge frame can reference only a verified image under the configured cache root.
// No arbitrary paths, remote URLs, or large Base64 payloads cross the JSONL boundary.
export function captionFile(root: string, digest: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
    throw new BridgeError('IMAGE_UNAVAILABLE', 'Invalid caption reference.');
  return join(root, digest + '.bin.' + id + '.tmp');
}

export async function readImage(root: string, digest: string, captionId?: string) {
  const invalid = new BridgeError('IMAGE_UNAVAILABLE', 'Cached image unavailable.');
  if (!/^[a-f0-9]{64}$/.test(digest)) throw invalid;
  const path = captionId === undefined ? join(root, digest + '.bin') : captionFile(root, digest, captionId);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW |
    constants.O_NONBLOCK).catch(() => { throw invalid; });
  try {
    const st = await file.stat();
    if (!st.isFile() || st.size > imageLimit || Date.now() - st.mtimeMs >= mediaMaxAge) throw invalid;
    const bytes = await file.readFile();
    const mimeType = imageType(bytes);
    if (!mimeType || fingerprint(bytes) !== digest) throw invalid;
    return { mimeType, bytes };
  } finally {
    await file.close();
  }
}

// Count actual image descriptors, skipping colour tables, extensions and sub-blocks.
// Searching compressed pixels for GIF separator bytes would give false positives.
export function gifInfo(bytes: Buffer) {
  if (imageType(bytes) !== 'image/gif' || bytes.length < 14) return;
  const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8);
  const table = (flags: number) => (flags & 128) ? 6 << (flags & 7) : 0;
  let offset = 13 + table(bytes[10]!);
  let frames = 0;
  while (offset < bytes.length) {
    const block = bytes[offset++];
    if (block === 0x3b) return frames && width && height ? { frames,width,height } : undefined;
    if (block === 0x21) offset++; // extension label
    else if (block === 0x2c) {
      if (offset + 10 > bytes.length) return;
      offset += 10 + table(bytes[offset+8]!); // descriptor, local palette, LZW code size
      frames++;
    } else return;
    while (offset < bytes.length) {
      const length = bytes[offset++]!;
      if (!length) break;
      offset += length;
    }
  }
}
