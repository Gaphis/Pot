import { services,defaultVoice } from './service-catalog.js';
import { defaults as contentDefaults } from './content/config.js';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repeatSettings } from './repeat-settings.js';
import { localInterest } from './interest-policy.js';
import { configSchema, personaSchema } from './contracts.js';
import {z} from 'zod';

function createMissing(path: string, value: unknown) {
  if (existsSync(path)) return;
  try {
    writeFileSync(path, typeof value==='string' ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

// Private settings stay on this machine. Never replace an existing file, even if malformed.
export function initLocalConfig(folder: string) {
  const harness = resolve(folder, 'harness.json');
  if (!existsSync(harness)) {
    createMissing(harness, JSON.parse(readFileSync(resolve(folder, 'harness.defaults.json'), 'utf8')));
  }
  createMissing(resolve(folder, 'persona.local.md'), '');
  createMissing(resolve(folder, 'persona.local.json'), { ref: 'persona.local.md' });
  createMissing(resolve(folder, 'personality-access.local.json'), { accounts:[], handled:[] });
  createMissing(resolve(folder, 'onebot.json'), {
    url: 'ws://127.0.0.1:6700/', selfId: '', groups: [], friends: [],
  });
  createMissing(resolve(folder, 'repeat.local.json'), repeatSettings.parse({}));
  createMissing(resolve(folder, 'interest.local.json'), localInterest.parse({}));
  createMissing(resolve(folder,'voice.local.json'),{
    enabled:false,provider:defaultVoice?.id,profiles:{},port:defaultVoice?.voice?.defaultPort,voice:'',timeoutSeconds:60,
  });
  createMissing(resolve(folder, 'content.local.json'), contentDefaults);
  createMissing(resolve(folder,'task-agents.local.json'),{types:{}});
  createMissing(resolve(folder,'search.local.json'), Object.fromEntries(services.filter(s=>s.localSearch).map(s=>[s.id,null])));
  createMissing(resolve(folder, 'bridges.local.json'), {enabled:['pi'],roles:{},options:{}});
  createMissing(resolve(folder, 'pi-environment.local.json'), { names:[] });
  createMissing(resolve(folder, 'pi-network.local.json'), { proxy: 'inherit' });
  createMissing(resolve(folder, 'qq-network.json'), { proxy: 'direct' });
  for (const {settings} of services) if (settings) createMissing(resolve(folder,settings.file),settings.defaults);
}

const manifest=personaSchema.omit({persona:true}).extend({
  ref:z.string().regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.md$/u),
});

// A ref names a Markdown file next to the card. A chat request cannot
// supply a file path. Only the validated manifest controls the reference.
export function readPersonality(file:string) {
  const {personaFile}=JSON.parse(readFileSync(file,'utf8'));
  const cardPath=resolve(dirname(file),personaFile);
  const raw=readFileSync(cardPath,'utf8');
  const card=JSON.parse(raw);
  if(!Object.hasOwn(card,'ref')){
    // Read old cards without silently rewriting a user's configuration.
    if(personaFile==='persona.local.json' && card.persona==='')card.persona='你是群聊助手。';
    return {card:personaSchema.parse(card)};
  }
  const {ref,participation}=manifest.parse(card);
  const path=resolve(dirname(cardPath),ref);
  const stat=lstatSync(path);
  if(!stat.isFile() || stat.size>65536)throw new Error('Invalid personality Markdown file.');
  const source=readFileSync(path,'utf8');
  const persona=source.trimEnd() || '你是群聊助手。';
  return {card:personaSchema.parse({persona,participation}),path,source,cardPath,raw};
}

export function loadConfig(path: string | URL) {
  const file = typeof path === 'string' ? path : fileURLToPath(path);
  const folder = dirname(file);
  if (basename(file) === 'harness.json' && existsSync(resolve(folder, 'harness.defaults.json'))) {
    initLocalConfig(folder);
  }
  return readConfig(file);
}

// Explicit CLI configuration must not initialize other application files.
export function readConfig(file:string) {
  const folder=dirname(file);
  const { personaFile, ...settings } = JSON.parse(readFileSync(file, 'utf8'));
  const interestFile=resolve(folder,'interest.local.json');
  if (basename(file)==='harness.json' && existsSync(interestFile)) {
    const stat=lstatSync(interestFile);
    if (!stat.isFile() || stat.size>262144) throw new Error('Invalid interest configuration.');
    settings.interestGroups=localInterest.parse(JSON.parse(readFileSync(interestFile,'utf8'))).byGroup;
  }
  const repeatFile=resolve(folder,'repeat.local.json');
  if (basename(file)==='harness.json' && existsSync(repeatFile)) {
    const stat=lstatSync(repeatFile);
    if (!stat.isFile() || stat.size>262144) throw new Error('Invalid repeat configuration.');
    settings.repeat=JSON.parse(readFileSync(repeatFile,'utf8'));
  }
  if (personaFile === undefined) return configSchema.parse(settings);
  return configSchema.parse({ ...settings, ...readPersonality(file).card });
}
