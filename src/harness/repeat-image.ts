import { execFile } from 'node:child_process';
import { animatedPng, imageType, stillWebp } from '../shared/media.js';

// A sticker can arrive as PNG via Favorites and as a recompressed JPEG via
// Photos. Decode only adjacent candidates, never media URLs or model captions.
function stillDecoder(bytes: Buffer) {
  switch (imageType(bytes)) {
    case 'image/jpeg': return 'mjpeg';
    case 'image/png': return animatedPng(bytes) ? undefined : 'png';
    case 'image/webp': return stillWebp(bytes) ? 'webp' : undefined;
    default: return undefined; // Never compare animations by just their first frame.
  }
}

async function preview(bytes: Buffer, codec: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const output = await new Promise<Buffer | undefined>(resolve => {
    const child = execFile('ffmpeg', [
      '-nostdin', '-v', 'error', '-threads', '1', '-max_alloc', '67108864', '-max_pixels', '4194304',
      '-protocol_whitelist', 'pipe', '-f', 'image2pipe', '-c:v', codec, '-i', 'pipe:0', '-an', '-sn', '-dn',
      '-vf', "scale=w='min(iw,256)':h='min(ih,256)':force_original_aspect_ratio=decrease:flags=area",
      '-frames:v', '1', '-threads', '1', '-pix_fmt', 'rgba', '-c:v', 'pam', '-f', 'image2pipe', 'pipe:1',
    ], {
      signal, timeout: 2500, killSignal: 'SIGKILL', encoding: 'buffer', maxBuffer: 256 * 256 * 4 + 256,
      windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }, (error, stdout) => resolve(error ? undefined : stdout));
    child.stdin?.on('error', () => {});
    child.stdin?.end(bytes);
  });
  signal.throwIfAborted();
  if (!output) return;
  const header = /^P7\nWIDTH (\d+)\nHEIGHT (\d+)\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n/
    .exec(output.toString('latin1', 0, 256));
  if (!header) return;
  const width = Number(header[1]), height = Number(header[2]);
  const pixels = output.subarray(header[0].length);
  if (width && height && pixels.length === width * height * 4) return { width, height, pixels };
}

export async function sameRepeatImage(first: Buffer, second: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (first.equals(second)) return true;
  const a = stillDecoder(first), b = stillDecoder(second);
  if (!a || !b) return false;
  const [left, right] = await Promise.all([preview(first, a, signal), preview(second, b, signal)]);
  if (!left || !right || left.width !== right.width || left.height !== right.height) return false;
  const { width, height } = left;
  const x = left.pixels, y = right.pixels;
  // Tolerate small compression errors. Reject localized edits (e.g. different
  // text on the same meme) even when the whole-frame average is very close.
  let total = 0;
  for (let row = 0; row < height; row += 16) {
    for (let col = 0; col < width; col += 16) {
      const rows = Math.min(16, height - row), cols = Math.min(16, width - col);
      let block = 0;
      for (let v = 0; v < rows; v++) {
        for (let u = 0; u < cols; u++) {
          const i = ((row + v) * width + col + u) * 4;
          const diff = Math.max(Math.abs(x[i]! - y[i]!), Math.abs(x[i+1]! - y[i+1]!),
            Math.abs(x[i+2]! - y[i+2]!), Math.abs(x[i+3]! - y[i+3]!));
          if (diff > 80) return false;
          block += diff;
        }
      }
      if (block > 16 * rows * cols) return false;
      total += block;
    }
  }
  return total <= 6 * width * height;
}
