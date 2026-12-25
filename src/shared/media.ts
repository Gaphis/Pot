import { createHash } from 'node:crypto';

export const maxVoiceBytes = 6 * 1024 * 1024;
export const mediaMaxHours = 7 * 24;
export const mediaMaxAge = mediaMaxHours * 3600000;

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
