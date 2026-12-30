import type { Config, VoiceProvider } from '../harness/contracts.js';
import type { DrawingProviders } from '../harness/drawings.js';
import type { ModelRouter } from '../harness/models.js';
import type { WebAgent, WebLookup } from '../harness/web.js';
import type { ImageCache } from './images.js';
import type { ModelContexts } from './model-contexts.js';
import type { PersonalityRuntime } from './personality.js';

export interface ControllerOptions {
  config: Config;
  configFile?: string;
  bridges?:import('../bridge/registry.js').BridgeRegistry;
  piNetwork?:import('./pi-network.js').PiNetwork;
  file: string;
  models: ModelRouter;
  allowSend: boolean;
  initialUrl: string;
  privateOnly?: boolean;
  images?: ImageCache;
  content?:import('./content-settings.js').ContentSettings;
  features?:import('./feature-settings.js').FeatureSettings;
  voice?: VoiceProvider;
  tools?: import('../harness/main-tools.js').MainToolRegistry;
  perPeer?: boolean;
  web?: WebLookup;
  draw?: DrawingProviders;
  contexts?: ModelContexts;
  webAgent?: WebAgent;
  personalityRuntime?: PersonalityRuntime;
}

// Existing embedders can keep passing positional arguments.
export type LegacyOptions = [
  Config,
  string,
  ModelRouter,
  boolean,
  string,
  boolean?,
  ImageCache?,
  boolean?,
  WebLookup?,
  DrawingProviders?,
  ModelContexts?,
  WebAgent?,
  PersonalityRuntime?,
];
export function options(args: [ControllerOptions] | LegacyOptions): ControllerOptions {
  if (args.length === 1) return args[0];
  const [
    config,
    file,
    models,
    allowSend,
    initialUrl,
    privateOnly,
    images,
    perPeer,
    web,
    draw,
    contexts,
    webAgent,
    personalityRuntime,
  ] = args;
  return {
    config,
    file,
    models,
    allowSend,
    initialUrl,
    privateOnly,
    images,
    perPeer,
    web,
    draw,
    contexts,
    webAgent,
    personalityRuntime,
  };
}
