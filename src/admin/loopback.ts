import { request } from 'node:http';
import { BridgeError } from '../bridge/protocol.js';

const unavailable = () => new BridgeError('LOCAL_SERVICE','Local service unavailable.');

// No redirects, external origins, inherited proxies, or user-supplied destinations.
export function local(port: number, path: string, signal: AbortSignal, json?: object, limit = 256 * 1024) {
  const payload = json && Buffer.from(JSON.stringify(json));
  return new Promise<Buffer>((resolve,reject) => {
    const req = request({ hostname:'127.0.0.1', port, path, signal, agent:false,
      method:payload ? 'POST' : 'GET', maxHeaderSize:16384,
      headers:payload ? {'Content-Type':'application/json','Content-Length':payload.length} : {},
    },res => {
      const chunks:Buffer[] = [];
      let bytes = 0;
      res.on('error',reject);
      if (res.statusCode!==200 || Number(res.headers['content-length'])>limit) {
        res.destroy(unavailable());
        return;
      }
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > limit) res.destroy(unavailable());
        else chunks.push(chunk);
      });
      res.on('end',()=>resolve(Buffer.concat(chunks,bytes)));
    });
    req.on('error',reject);
    req.end(payload);
  });
}
