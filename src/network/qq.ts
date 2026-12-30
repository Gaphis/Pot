import { bridgeEnvironment } from '../shared/bridge-env.js';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { TLSSocket } from 'node:tls';
import { HttpsProxyAgent } from 'https-proxy-agent';

export function readProxy(value: unknown): string {
  if (value === 'direct') return value;
  if (typeof value === 'string' && URL.canParse(value)) {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && url.pathname === '/' &&
        !url.username && !url.password && !url.search && !url.hash) return url.origin;
  }
  throw new Error('Invalid proxy in config/qq-network.json. Use direct or an HTTP(S) proxy URL.');
}

const local = new URL('../../config/qq-network.local.json', import.meta.url);
const defaults = new URL('../../config/qq-network.json', import.meta.url);
// Imports can run before the first launch has generated the local configuration.
const source = existsSync(local) ? local : defaults;
export let qqProxy = existsSync(source) ? readProxy(JSON.parse(readFileSync(source, 'utf8')).proxy) : 'direct';

// Dedicated agents never consult globalAgent, NODE_USE_ENV_PROXY or inherited WSL proxies.
const direct = { keepAlive: true, proxyEnv: {} };
const plain = new http.Agent(direct);
const secure = new https.Agent(direct);
const createTunnel = (value: string) => value === 'direct' ? undefined : new HttpsProxyAgent(value, { negotiate: false });
let tunnel = createTunnel(qqProxy);

export function saveProxy(value: unknown) {
  const proxy = readProxy(value);
  const next = createTunnel(proxy);
  const temp = new URL(local.href + '.tmp');
  writeFileSync(temp, JSON.stringify({ proxy }) + '\n', { mode: 0o600 });
  renameSync(temp, local);
  tunnel?.destroy();
  qqProxy = proxy;
  tunnel = next;
}

export function qqAgent(address: string) {
  const { protocol, hostname } = new URL(address);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
  if (protocol === 'ws:' && loopback) return plain;
  if (protocol !== 'wss:' && protocol !== 'https:') throw new Error('QQ transport requires TLS.');
  return !loopback && tunnel ? tunnel : secure;
}

// For a separately launched protocol process. Leave Pot and the model provider untouched.
export function protocolEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Protocol clients do not need the model credentials or startup hooks
  // inherited by Pot. Keep the local desktop/session paths they may need.
  const env = bridgeEnvironment(parent, [
    'HOME','USER','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramData','WINDIR',
    'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR',
    'DISPLAY','WAYLAND_DISPLAY','XAUTHORITY','DBUS_SESSION_BUS_ADDRESS',
  ]);
  const bypass = qqProxy === 'direct' ? '*' : 'localhost,127.0.0.1,::1';
  env.NO_PROXY = env.no_proxy = bypass;
  env.NODE_USE_ENV_PROXY = qqProxy === 'direct' ? '0' : '1';
  if (qqProxy !== 'direct') {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) env[key] = env[key.toLowerCase()] = qqProxy;
  }
  return env;
}

export function probeQQ() {
  // Reachability check only. Never pass account credentials or follow redirections.
  const address = 'https://api.bot.qq.com/gateway';
  return new Promise<number>((resolve, reject) => {
    const req = https.get(address, { agent: qqAgent(address), signal: AbortSignal.timeout(6000) }, res => {
      res.resume();
      if (res.statusCode === 407 || !(res.socket instanceof TLSSocket)) reject(new Error('Proxy tunnel failed.'));
      else resolve(res.statusCode ?? 0);
    });
    req.once('error', reject);
  });
}
