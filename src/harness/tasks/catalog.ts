import { z } from 'zod';
import { lstatSync,readFileSync } from 'node:fs';
import { services } from '../service-catalog.js';
import type { ServicePlugin } from '../service-plugin.js';
import type { TaskType } from './api.js';
import { containsCredentials } from '../../shared/sensitive-text.js';

const id=z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const type=z.strictObject({
  publicLookup:z.boolean().optional(),
  provider:id,enabled:z.boolean().default(false),
  description:z.string().trim().min(1).max(160).refine(value=>!containsCredentials(value) && !/[\u0000-\u001f]/u.test(value)),
  options:z.record(z.string(),z.unknown()),
  reuse:z.boolean().default(false),idleMinutes:z.int().min(1).max(1440).default(15),
  maxSteps:z.int().min(1).max(24).default(8),timeoutMs:z.int().min(1000).max(900000).default(180000),
});
const config=z.strictObject({types:z.record(z.string(),z.unknown()).refine(map=>Object.keys(map).length<=24)});

// This runs on local configuration only. Factories validate but must
// never launch a process, perform discovery or send network requests here.
export function taskCatalog(raw:unknown,plugins:readonly ServicePlugin[]=services):TaskType[] {
  const entries=Object.entries(config.parse(raw).types);
  const accepted:TaskType[]=[];
  let invalid=0;
  for (const [index,[key,input]] of entries.entries()) {
    try {
      const {enabled,options,...item}=type.parse(input);
      if (!enabled) continue;
      const factory=plugins.find(p=>p.id===item.provider)?.tasks;
      if (!factory) {
        invalid++;
        console.warn('后台任务 '+id.parse(key)+' 的服务 '+item.provider+' 未安装，已跳过。');
        continue;
      }
      accepted.push({id:id.parse(key),...item,source:factory(options)});
    } catch {
      invalid++;
      const name=id.safeParse(key).success ? key : '第 '+(index+1)+' 项';
      console.warn('后台任务 '+name+' 配置无效，已跳过。');
    }
  }
  if (invalid && !accepted.length) throw Error('No valid task providers.');
  return accepted;
}

export function loadTaskTypes(file:string) {
  try {
    const info=lstatSync(file,{throwIfNoEntry:false});
    if (!info) return [];
    if (!info.isFile() || info.size>262144) throw Error();
    return taskCatalog(JSON.parse(readFileSync(file,'utf8')));
  } catch {
    console.warn('后台任务配置无效，已停用外部任务类型。请检查 task-agents.local.json。');
    return [];
  }
}
