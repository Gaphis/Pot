import type { Config, ModelTarget } from '../contracts.js';

type Flags={deepseek:boolean;openai:boolean};
type Targets=Config['profiles'][string];

// Pre-bridge launchers require an explicit opt-in and credentials per provider.
export function legacyProblem(targets:Targets,enabled:Flags) {
  for (const {provider} of Object.values(targets)) {
    if ((provider!=='deepseek' && provider!=='openai') || !enabled[provider]) return 'DISABLED';
    const key=provider==='deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY';
    if (!process.env[key]?.trim()) return 'NO_KEY';
  }
}

export function legacyDrawingImages(target:ModelTarget) {
  return target.provider==='deepseek' && target.model==='deepseek-flash';
}
