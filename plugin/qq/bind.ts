// The official connector uses node:https internally. Isolate its agent and lifetime from Pot and Pi.
import https from 'node:https';
import { parentPort } from 'node:worker_threads';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
import { encode } from 'uqr';
import { qqAgent } from '../../network/qq.js';

if (!parentPort) throw new Error('QQ binding requires a dedicated worker.');
const port = parentPort;
Object.assign(https, { globalAgent: qqAgent('https://q.qq.com') });
startQrConnect({
  onQrDisplayed(url) {
    const parsed = new URL(url);
    if (parsed.origin !== 'https://q.qq.com') return port.postMessage({ error: true });
    port.postMessage({ qr: encode(url, { border: 4, ecc: 'M' }).data });
  },
  onQrExpired() { port.postMessage({ expired: true }); },
  onSuccess([credentials]) {
    port.postMessage({ credentials: credentials && { appId: credentials.appId, appSecret: credentials.appSecret } });
  },
  onFailure() { port.postMessage({ error: true }); },
}, { displayQrCodeToConsole: false });
