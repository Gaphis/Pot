import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const piProxyFile = fileURLToPath(new URL('../../../../config/pi-network.local.json',import.meta.url));

// The saved address is displayed to the owner. Credentials belong only in
// the inherited environment or Pi settings, never in a dashboard snapshot.
export function parsePiProxy(value:unknown) {
  if (value==='inherit' || value==='direct') return value;
  if (typeof value==='string' && /^https?:\/\/[^\s/?#@\\]+\/?$/i.test(value) &&
      value.length<=512 && URL.canParse(value)) {
    const url=new URL(value);
    if (url.port!=='0' && !url.username && !url.password) return url.origin;
  }
  throw new Error('Pi 代理仅支持不含账号、密码、路径或查询参数的 HTTP(S) 地址。');
}

export function readPiProxy(file=piProxyFile):string|null {
  try {
    const info=lstatSync(file,{throwIfNoEntry:false});
    if (!info) return 'inherit';
    if (!info.isFile() || info.size>4096) return null;
    return parsePiProxy(JSON.parse(readFileSync(file,'utf8')).proxy);
  } catch { return null; }
}

// Derive the environment before launching Node. WebSocket clients and the
// standalone Pi CLI may capture proxy variables before loading any settings.
export function piEnvironment(parent:NodeJS.ProcessEnv, proxy=readPiProxy()):NodeJS.ProcessEnv {
  const env={...parent};
  delete env.ONEBOT_ACCESS_TOKEN;
  applyPiNetwork(env,proxy);
  return env;
}

// Mutate only a private copy for the child, or the isolated bridge itself.
// Mark managed launches so an external Lite bridge cannot override the host.
export function applyPiNetwork(env:NodeJS.ProcessEnv, proxy=readPiProxy()) {
  if (proxy===null) throw new Error('Pi 网络配置无效，请检查 config/pi-network.local.json。');
  env.POT_PI_NETWORK=proxy==='inherit' || proxy==='direct' ? proxy : 'custom';
  if (proxy==='inherit') return;
  for (const key of Object.keys(env)) {
    if (/^(?:(?:https?|all|no|wss?)_proxy|npm_config_(?:https?_)?proxy|node_use_env_proxy)$/i.test(key)) delete env[key];
  }
  const direct=proxy==='direct';
  const bypass=direct ? '*' : 'localhost,127.0.0.1,::1,[::1]';
  env.NO_PROXY=env.no_proxy=bypass;
  if (direct) {
    // An empty value also prevents the Pi CLI's nullish httpProxy fallback.
    env.HTTP_PROXY=env.HTTPS_PROXY='';
    env.NODE_USE_ENV_PROXY='0';
    if (env.NODE_OPTIONS) env.NODE_OPTIONS=env.NODE_OPTIONS.replace(/(^|\s)--use-env-proxy(?=\s|$)/g,' ').trim();
  } else {
    for (const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY']) env[key]=env[key.toLowerCase()]=proxy;
    env.NODE_USE_ENV_PROXY='1';
  }
}
