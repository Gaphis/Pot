import { createHash } from 'node:crypto';

export const maxVoiceBytes = 6 * 1024 * 1024;
export const mediaMaxHours = 7 * 24;
export const mediaMaxAge = mediaMaxHours * 3600000;

// QQ rejects a payload exactly at this boundary.
export const qqImageLimit = 5 * 1024 * 1024;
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

// APNG declares its animation control chunk before the first IDAT. Jump
// over each payload (including metadata) and CRC, never search compressed data.
export function animatedPng(bytes:Buffer) {
  if (imageType(bytes)!=='image/png') return false;
  for (let at=8;at+12<=bytes.length;) {
    const size=bytes.readUInt32BE(at);
    if (size>bytes.length-at-12) return false;
    const tag=bytes.toString('latin1',at+4,at+8);
    if (tag==='acTL') return true;
    if (tag==='IDAT' || tag==='IEND') return false;
    at+=size+12;
  }
  return false;
}

// Inspect RIFF headers, not EXIF or compressed pixel data. A malformed
// container is not a candidate for the lossy still-image comparison.
export function stillWebp(bytes:Buffer) {
  if (imageType(bytes)!=='image/webp' || bytes.readUInt32LE(4)!==bytes.length-8) return false;
  let frame=false;
  for (let at=12;at<bytes.length;) {
    if (at+8>bytes.length) return false;
    const size=bytes.readUInt32LE(at+4);
    const next=at+8+size+(size&1);
    if (next>bytes.length) return false;
    const chunk=bytes.toString('latin1',at,at+4);
    if (chunk==='VP8X' && (size!==10 || (bytes[at+8]!&0x02)!==0)) return false;
    if (chunk==='ANIM' || chunk==='ANMF') return false;
    if (chunk==='VP8 ' || chunk==='VP8L') {
      if (frame) return false;
      frame=true;
    }
    at=next;
  }
  return frame;
}
