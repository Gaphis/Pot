import { setTimeout as wait } from 'node:timers/promises';
import { BridgeError } from '../../shared/errors.js';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../harness/config.js';
import { ModelRouter } from '../../harness/models.js';
import { PiProvider } from '../../harness/pi-provider.js';
import { agentRole, piTargetFor, type PiSelection } from '../../shared/model-contract.js';
import { toolProviders } from '../tool-providers.js';
import { ImageCache } from '../images.js';
import { WebLookup } from '../../harness/web.js';
import { Controller } from '../controller.js';
import { ModelContexts } from '../model-contexts.js';
import { CleanupStack } from './cleanup.js';
import { values } from '../launch.js';
import { initialOneBotUrl } from '../transport/onebot.js';
import type { Health, PollCursor } from './ipc.js';

// This process alone owns the transport, SQLite handles and in-memory chat.
interface RuntimeHooks {
  canRestart(): boolean;
  restart(): void;
  health(data: Health): void;
}

export async function openBot(hooks:RuntimeHooks) {
  const resources = new CleanupStack();
  try {
    return await assembleBot(hooks,resources);
  } catch (error) {
    await resources.close().catch(()=>console.error('启动失败，部分资源未能正常关闭。'));
    throw error;
  }
}

async function assembleBot(hooks:RuntimeHooks,resources:CleanupStack) {
  const root = fileURLToPath(new URL('../../../config/', import.meta.url));
  const config = loadConfig(root + 'harness.json');
  const limits = config.profiles[values.profile];
  if (!limits || !Object.hasOwn(config.profiles,values.profile)) throw new Error('Unknown model profile.');
  const enabled = { deepseek: values['enable-deepseek'], openai: values['enable-openai'] };
  const cacheFolder = resolve(root, '../tmp/qq-images');
  const imageRoot = values['qq-images'] ? cacheFolder : undefined;
  let selection:PiSelection|undefined;
  let pi:PiProvider|undefined;
  resources.defer(()=>pi?.close());
  if(values.pi){
    // Selection has no remote inference or tool side effect. Allow one
    // clean replacement on transport loss within the 30 s startup budget.
    // A malformed selection or missing credentials need operator action.
    for (let attempt=0;attempt<2;attempt++) {
      try {
        pi=new PiProvider('pi',imageRoot);
        selection=await pi.selection();
        break;
      } catch (error) {
        await pi?.close();
        pi=undefined;
        const transient=error instanceof BridgeError && ['BRIDGE_EXIT','TIMEOUT'].includes(error.code);
        if (!transient || attempt!==0 || !config.connectionRetries) {
          console.error('Pi Bridge 未就绪，请检查 Pi 安装和配置。当前仅启动管理服务。');
          break;
        }
        await wait(400);
      }
    }
    if(!selection || !piTargetFor(selection,'main').ready || !piTargetFor(selection,'interest').ready){
      await pi?.close();
      pi=undefined;
    }
  }else{
    // Compatibility for hosts explicitly launched with the old provider flags.
    const configured=Object.values(limits).every(({provider:p})=>(p==='deepseek'||p==='openai') && enabled[p] &&
      (p==='deepseek'?process.env.DEEPSEEK_API_KEY:process.env.OPENAI_API_KEY)?.trim());
    if(configured)pi=new PiProvider(enabled,imageRoot);
  }
  const profile=values.pi?'pi':values.profile;
  const legacyDeepseek = !values.pi && enabled.deepseek && !!process.env.DEEPSEEK_API_KEY?.trim();
  const search = values['qq-search'] && pi && legacyDeepseek ? new WebLookup(pi) : undefined;
  // Only the Pi subprocess needs provider credentials.
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  // Pi chooses the models. The saved profile supplies only token budgets
  // and is never rewritten when a replacement bridge publishes new routes.
  const piProviders = (current?:PiSelection) => {
    const providers:Record<string,PiProvider> = {};
    if (!current || !pi) return providers;
    for (const role of agentRole.options) {
      const target=piTargetFor(current,role);
      if (target.ready) providers[target.provider]=pi;
    }
    return providers;
  };
  const providers = values.pi ? piProviders(selection) : {
    deepseek:enabled.deepseek ? pi : undefined,openai:enabled.openai ? pi : undefined,
  };
  const settingsFile = resolve(values.settings ?? root + 'admin.local.json');
  const settingsDir = dirname(settingsFile);
  const memoryRoot = resolve(settingsDir, basename(settingsDir) === 'config' ? '..' : '.', 'memory');
  const contexts = new ModelContexts(resolve(memoryRoot, 'model-context'), config.profileRefresh.retentionDays);
  const router = new ModelRouter(config,values.profile,providers,undefined,selection,key=>contexts.session(key));
  const {voice,webAgent,drawings} = toolProviders(root,config,router,!!(values['qq-search'] && pi));
  // Static repeats compare originals even when the selected Pi models are text-only.
  // Previously downloaded originals still expire while vision or Pi is offline.
  const managedCache = (imageRoot && pi) || existsSync(cacheFolder)
    ? new ImageCache(cacheFolder, config.imageCache, router) : undefined;
  if (managedCache) resources.defer(()=>managedCache.close());
  const cache = imageRoot && pi ? managedCache : undefined;
  const manager = new Controller({
    config,
    configFile: root + 'harness.json',
    file: settingsFile,
    models: router,
    allowSend: values['onebot-send'],
    initialUrl: initialOneBotUrl(root + 'onebot.json'),
    privateOnly: values['qq-private-send'],
    images: cache,
    voice,
    perPeer: true,
    web: search,
    draw: drawings,
    contexts,
    webAgent,
    personalityRuntime: {
      configFile: root + 'harness.json',
      canRestart: hooks.canRestart,
      restart: hooks.restart,
    },
  });
  resources.defer(()=>manager.shutdown());
  if (values.pi && !pi) manager.modelUnavailableAtStartup(!!selection);
  const health = ():Health => {
    const main=values.pi ? router.agentModels?.main : limits.main;
    return {modelReady:router.ready,profile,provider:main?.provider ?? 'pi',model:main?.model ?? 'unconfigured'};
  };
  resources.defer(router.onAvailability(()=>hooks.health(health())));
  if (pi) pi.onHealth = (connected, next) => {
    if (next) router.refreshPi(next,piProviders(next));
    manager.bridgeStatus(connected, search);
    hooks.health(health());
  };

  return {
    manager,
    health,
    snapshot: (full:boolean,cursor?:PollCursor) => ({
      ...manager.snapshot(full,cursor), ...health(), agentModels:router.agentModels,
    }),
    close: () => resources.close(),
  };
}
