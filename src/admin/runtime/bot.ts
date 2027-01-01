import { BridgeRegistry } from '../../bridge/registry.js';
import { bridgePlugins } from '../../plugin/bridge/catalog.js';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../harness/config.js';
import { ModelRouter } from '../../harness/models.js';
import { legacyProblem } from '../../harness/models/legacy.js';
import { PiNetwork } from '../pi-network.js';
import { PiProvider } from '../../harness/pi-provider.js';
import { toolProviders } from '../tool-providers.js';
import { FeatureSettings } from '../feature-settings.js';
import { ContentSettings } from '../content-settings.js';
import { ImageCache } from '../images.js';
import { WebLookup } from '../../harness/web.js';
import { Controller } from '../controller.js';
import { ModelContexts } from '../model-contexts.js';
import { CleanupStack } from './cleanup.js';
import { values } from '../launch.js';
import { initialOneBotUrl } from '../transport/onebot.js';
import type { Health, PollCursor, StateView } from './ipc.js';

// This process alone owns the transport, SQLite handles and in-memory chat.
interface RuntimeHooks {
  connecting?(timeoutMs:number):void;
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
  const bridges=values.bridges ? new BridgeRegistry(bridgePlugins,root+'bridges.local.json',
    imageRoot,process.env,!!config.connectionRetries,()=>config.connectionTimeoutMs) : undefined;
  const piNetwork=new PiNetwork(bridges);
  let pi:PiProvider|undefined;
  if (bridges) {
    resources.defer(()=>bridges.close());
    hooks.connecting?.(config.connectionTimeoutMs);
    await bridges.start();
  } else {
    resources.defer(()=>pi?.close());
    // Compatibility for hosts explicitly launched with the old provider flags.
    if(!legacyProblem(limits,enabled) && piNetwork.active)pi=new PiProvider(enabled,imageRoot,false,piNetwork.active);
  }
  const profile=bridges ? bridges.routes().main.id : values.profile;
  const legacyDeepseek = !values.bridges && enabled.deepseek && !!process.env.DEEPSEEK_API_KEY?.trim();
  const search = values['qq-search'] && pi && legacyDeepseek ? new WebLookup(pi) : undefined;
  // Spawn environments have captured the credentials each plugin declares.
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  const providers = {
    deepseek:enabled.deepseek ? pi : undefined,openai:enabled.openai ? pi : undefined,
  };
  const settingsFile = resolve(values.settings ?? root + 'admin.local.json');
  const settingsDir = dirname(settingsFile);
  const memoryRoot = resolve(settingsDir, basename(settingsDir) === 'config' ? '..' : '.', 'memory');
  const contexts = new ModelContexts(resolve(memoryRoot, 'model-context'), config.profileRefresh.retentionDays);
  const router = new ModelRouter(config,values.profile,providers,undefined,undefined,key=>contexts.session(key));
  if (bridges) router.bindBridges(bridges.routes());
  const content=new ContentSettings(root+'content.local.json',router);
  resources.defer(()=>content.registry.close());
  const {voice,webAgent,drawings,reload,failures} = toolProviders(root,config,router,!!(values['qq-search'] && (bridges || pi)),content.registry);
  // Static repeats compare originals even when the selected Pi models are text-only.
  // Previously downloaded originals still expire while vision or Pi is offline.
  const managedCache = imageRoot || existsSync(cacheFolder)
    ? new ImageCache(cacheFolder, config.imageCache, content.registry) : undefined;
  if (managedCache) resources.defer(()=>managedCache.close());
  // A resolver can be enabled after startup even if Pi did not start.
  const cache = imageRoot ? managedCache : undefined;
  const manager = new Controller({
    config,piNetwork,bridges,
    configFile: root + 'harness.json',
    file: settingsFile,
    models: router,
    allowSend: values['onebot-send'],
    initialUrl: initialOneBotUrl(root + 'onebot.json'),
    privateOnly: values['qq-private-send'],
    images: cache,
    content,
    features:new FeatureSettings(root,config,reload),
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
  if (bridges && !router.ready) manager.modelUnavailableAtStartup(!!bridges.routes().main.connection);
  const health = ():Health => {
    const main=values.bridges ? router.agentModels?.main : limits.main;
    return {modelReady:router.ready,profile:bridges ? bridges.routes().main.id : profile,provider:main?.provider ?? 'unconfigured',model:main?.model ?? 'unconfigured'};
  };
  resources.defer(router.onAvailability(()=>hooks.health(health())));
  if (bridges) bridges.onChange=(routes,id,ready)=>{
    router.bindBridges(routes);
    manager.bridgeStatus(ready,search,id);
    hooks.health(health());
  };
  if (pi) pi.onHealth = (connected) => {
    manager.bridgeStatus(connected,search,'pi');
    hooks.health(health());
  };

  return {
    manager,
    health,
    snapshot: (view:StateView,cursor?:PollCursor) => ({
      ...manager.snapshot(view==='full',cursor,view==='plugins'||view==='full'),
      serviceFailures:view==='plugins'||view==='full' ? failures() : undefined,
      ...(view==='interest' && {gateSamples:manager.gateSamples(),shortPreview:manager.shortPreview()}), ...health(), agentModels:router.agentModels,bridges:bridges?.snapshot(),
    }),
    close: () => resources.close(),
  };
}
