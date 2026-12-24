import { parentPort, workerData } from 'node:worker_threads';
import { encode } from 'silk-wasm';

// Keep the synchronous work inside the WASM encoder off the gateway loop.
const { pcm, rate } = workerData as {pcm: Uint8Array; rate: number};
const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
// Base sometimes prefixes a long silent pad. Keep 140 ms of onset and
// preserve all pauses inside the spoken line.
const first = samples.findIndex(sample => Math.abs(sample) >= 160);
if (first < 0) throw new Error('Silent audio.');
const start = Math.max(0, first - Math.floor(rate * 0.14));
const { data } = await encode(pcm.slice(start * 2), rate);
parentPort!.postMessage(data);
