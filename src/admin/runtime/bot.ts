import { existsSync, readFileSync } from 'node:fs';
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
    try {
      pi=new PiProvider('pi',imageRoot);
      selection=await pi.selection();
    } catch {
      console.error('Pi Bridge 未就绪，请检查 Pi 安装和配置。当前仅启动管理服务。');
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
  const routes=structuredClone(limits);
  function applyRoutes(){
    // Pi owns the model selection. Keep only per-task token budgets from Pot.
    for(const role of Object.keys(routes) as (keyof typeof routes)[]){
      const target=selection && piTargetFor(selection,role);
      routes[role].provider=target?.provider??'pi';
      routes[role].model=target?.model??'unconfigured';
      routes[role].reasoning=target?.reasoning??'none';
    }
    config.profiles[profile]=routes;
  }
  if (values.pi) applyRoutes();
  const legacyDeepseek = !values.pi && enabled.deepseek && !!process.env.DEEPSEEK_API_KEY?.trim();
  const resolveModels = () => selection && Object.fromEntries(agentRole.options.map(role=>[role,piTargetFor(selection!,role)]));
  let activeModels = resolveModels();
  const search = values['qq-search'] && pi && legacyDeepseek ? new WebLookup(pi) : undefined;
  // Only the Pi subprocess needs provider credentials.
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  const piProviders = () => Object.fromEntries(Object.values(activeModels??{}).filter(m=>m.ready).map(m=>[m.provider,pi]));
  const providers = values.pi ? piProviders() : {deepseek:pi,openai:pi};
  const settingsFile = resolve(values.settings ?? root + 'admin.local.json');
  const settingsDir = dirname(settingsFile);
  const memoryRoot = resolve(settingsDir, basename(settingsDir) === 'config' ? '..' : '.', 'memory');
  const contexts = new ModelContexts(resolve(memoryRoot, 'model-context'), config.profileRefresh.retentionDays);
  const router = new ModelRouter(config,profile,providers,undefined,selection,key=>contexts.session(key));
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
    initialUrl: JSON.parse(readFileSync(root + 'onebot.json', 'utf8')).url,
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
  const health = () => ({modelReady:router.ready,profile,provider:routes.main.provider,model:routes.main.model});
  let wasReady=router.ready;
  router.onUsage(()=>{
    if (wasReady===router.ready) return;
    wasReady=router.ready;
    hooks.health(health());
  });
  if (pi) pi.onHealth = (connected, next) => {
    if (next && pi) {
      selection = next;
      applyRoutes();
      activeModels = resolveModels();
      router.refreshPi(next, piProviders());
    }
    manager.bridgeStatus(connected, search);
    wasReady=router.ready;
    hooks.health(health());
  };

  return {
    manager,
    health,
    snapshot: (full:boolean,cursor?:PollCursor) => ({
      ...manager.snapshot(full,cursor), ...health(), agentModels:activeModels,
    }),
    close: () => resources.close(),
  };
}
