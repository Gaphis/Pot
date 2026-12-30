import { applyPiNetwork } from '../network.js';
import { proxyEnvironment } from '../../../../shared/proxy-env.js';
import type { SettingsManager } from '@earendil-works/pi-coding-agent';
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

// The standalone Pi CLI installs its HTTP dispatcher at bootstrap. Embedding
// ModelRuntime skips that step. Configure only the isolated Pi processes here.
export function configurePiNetwork(settings?:SettingsManager) {
  const env=process.env;
  // A standalone JSONL bridge has no PiProvider parent to supply settings.
  if (!env.POT_PI_NETWORK) applyPiNetwork(env);
  if (env.POT_PI_NETWORK==='direct') {
    setGlobalDispatcher(new Agent({allowH2:false}));
    return;
  }
  const {httpProxy,httpsProxy,noProxy}=proxyEnvironment(env,settings?.getGlobalSettings().httpProxy);
  if(!httpProxy && !httpsProxy)return;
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
