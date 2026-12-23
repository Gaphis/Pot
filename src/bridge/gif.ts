import { execFile } from 'node:child_process';
import { gifInfo, imageType } from './image-file.js';

// Preserve the original GIF as the first input. Decode the other samples in a
// time-limited process, using only pipes and no inherited provider credentials.
export function sampleIndices(count: number) {
  const steps = Math.min(count - 1, 4);
  return Array.from({length:steps}, (_,i) => Math.round((i + 1) * (count - 1) / steps));
}

function splitPng(data: Buffer, count: number) {
  const frames: Buffer[] = [];
  let offset = 0;
  while (offset < data.length && frames.length < count) {
    const start = offset;
    if (imageType(data.subarray(offset)) !== 'image/png') return [];
    offset += 8;
    let complete = false;
    while (offset + 12 <= data.length) {
      const size = data.readUInt32BE(offset) + 12;
      complete = data.toString('latin1',offset+4,offset+8) === 'IEND';
      offset += size;
      if (complete) break;
    }
    if (!complete || offset > data.length) return [];
    frames.push(data.subarray(start,offset));
  }
  return frames.length === count && offset === data.length ? frames : [];
}

export async function motionFrames(bytes: Buffer, signal: AbortSignal) {
  const info = gifInfo(bytes);
  if (!info || info.frames < 2) return [];
  const { width,height,frames } = info;
  if (frames > 1200 || width > 4096 || height > 4096 ||
      width * height > 4000000 || width * height * frames > 300000000) return [];
  const picks = sampleIndices(frames);
  const select = picks.map(n => 'eq(n\\,' + n + ')').join('+');
  const maxBuffer = Math.min(12 * 1024 * 1024, 35 * 1024 * 1024 - bytes.length);
  signal.throwIfAborted();
  const png = await new Promise<Buffer>((resolve) => {
    const proc = execFile('ffmpeg', [
      '-v','error','-nostdin','-threads','1','-max_alloc','67108864','-protocol_whitelist','pipe',
      '-f','gif','-ignore_loop','1','-i','pipe:0','-an','-sn','-dn',
      '-vf','select=' + select,'-fps_mode','passthrough','-threads','1','-frames:v',String(picks.length),
      '-c:v','png','-f','image2pipe','pipe:1',
    ], { encoding:'buffer', signal, timeout:5000, killSignal:'SIGKILL', maxBuffer,
      env:{ PATH:process.env.PATH, SystemRoot:process.env.SystemRoot }, windowsHide:true },
    (err, stdout) => resolve(err ? Buffer.alloc(0) : stdout));
    proc.stdin?.on('error', () => {});
    proc.stdin?.end(bytes);
  });
  signal.throwIfAborted();
  return splitPng(png,picks.length);
}
