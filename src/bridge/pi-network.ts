import type { SettingsManager } from '@earendil-works/pi-coding-agent';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

// The standalone Pi CLI installs its HTTP dispatcher at bootstrap. Embedding
// ModelRuntime skips that step. Configure only the isolated Pi processes here.
export function configurePiNetwork(settings?:SettingsManager) {
  const env=process.env;
  const fallback=settings?.getGlobalSettings().httpProxy?.trim() || env.all_proxy || env.ALL_PROXY;
  const normalize = (value?: string) => value?.replace(/^socks5h:/i, 'socks5:');
  const httpProxy=normalize(env.http_proxy ?? env.HTTP_PROXY ?? fallback);
  const httpsProxy=normalize(env.https_proxy ?? env.HTTPS_PROXY ?? fallback ?? httpProxy);
  if(!httpProxy && !httpsProxy)return;
  const noProxy=[env.no_proxy ?? env.NO_PROXY,'localhost','127.0.0.1','[::1]'].filter(Boolean).join(',');
  // Pi's native WebSocket transport reads the environment directly.
  if(httpProxy)env.HTTP_PROXY=httpProxy;
  if(httpsProxy)env.HTTPS_PROXY=httpsProxy;
  env.NO_PROXY=env.no_proxy=noProxy;
  const timeout=settings?.getHttpIdleTimeoutMs()??300000;
  setGlobalDispatcher(new EnvHttpProxyAgent({
    httpProxy,httpsProxy,noProxy,allowH2:false,proxyTunnel:true,
    bodyTimeout:timeout,headersTimeout:timeout,connect:{autoSelectFamilyAttemptTimeout:2000},
  }));
}
