import { z } from 'zod';
import { updateConfig } from '../shared/config-store.js';
import { hash } from '../shared/storage.js';
import { InputError } from '../shared/errors.js';
import { manifests } from '../plugin/content/manifests.js';
import { ContentRegistry,openContentRegistry } from '../harness/content/registry.js';
import { cacheHours,contentConfig,selection,senderSelection,upgradeContent,readContentConfig } from '../harness/content/config.js';
import type { ContentModels } from '../harness/content/plugin.js';

const descriptors=new Map(manifests.map(item=>[item.id,item]));
const httpPlugin=manifests.find(plugin=>plugin.editor==='http-image')?.id;
const revision=z.string().length(64);
const change=z.strictObject({version:revision,resolvers:selection,cacheHours});
const service=z.strictObject({
  version:revision,id:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/),
  action:z.enum(['add','edit','remove']),endpoint:z.string().trim().max(2048).optional(),
  tasks:z.array(z.enum(['image','detail'])).min(1).max(2).optional(),
  timeoutSeconds:z.int().min(1).max(120).optional(),
});

const version=(raw:unknown)=>hash(JSON.stringify(upgradeContent(raw)));

export class ContentSettings {
  readonly registry:ContentRegistry;
  private warning='';
  constructor(private readonly file:string,models:ContentModels) {
    this.registry=openContentRegistry(models,file,ids=>{
      this.warning=(ids.length?'内容服务 '+ids.join('、')+' 配置无效，已停用相关操作。':'内容解析配置无效。')+
        '请检查 content.local.json 后重新载入。';
    });
  }
  snapshot() {
    const {config,choices,senderChoices}=this.registry;
    const services=Object.entries(config.providers).map(([id,{plugin,options}])=>({
      id,plugin,label:descriptors.get(plugin)?.label,roles:descriptors.get(plugin)?.roles,hint:descriptors.get(plugin)?.hint,
      sends:Object.entries(senderChoices).filter(([,ids])=>ids.includes(id)).map(([kind])=>kind),
      controls:Object.entries(this.registry.controls(plugin)??{}).map(([key,rule])=>({
        ...rule,key,value:options[key]??rule.initial,
      })),tasks:Object.entries(choices).filter(([,ids])=>ids.includes(id)).map(([kind])=>kind),
      ...(descriptors.get(plugin)?.editor==='http-image' && {editor:'http-image',timeoutSeconds:options.timeoutSeconds ?? 30}),
    }));
    return {version:version(config),resolvers:config.resolvers,senders:config.senders,senderChoices,
      cacheHours:config.cacheHours,choices,services,
      canAddImageService:!!httpPlugin,
      audioReady:this.registry.get('audio')?.supports('audio/pcm','transcribe') ?? false,
      warning:this.warning};
  }
  reload() {
    try { this.registry.prepare(readContentConfig(this.file))(); this.warning=''; }
    catch { throw new InputError('内容解析配置无效，已保留当前设置。'); }
  }
  private commit(previous:string,next:z.infer<typeof contentConfig>) {
    if (this.warning) throw new InputError(this.warning);
    if (Buffer.byteLength(JSON.stringify(next,null,2))>=262144) throw new InputError('解析配置文件过大。');
    let apply:ReturnType<ContentRegistry['prepare']>;
    try { apply=this.registry.prepare(next); }
    catch { throw new InputError('请检查服务地址及解析能力。仅支持 HTTPS 或本机回环 HTTP。'); }
    try {
      updateConfig(this.file,{previous,current:version(this.registry.config),read:version,
        patch:disk=>Object.assign(disk,next),apply,conflict:'解析设置已变化，请重新载入。'});
    } finally {
      apply.discard();
    }
  }
  save(raw:unknown) {
    const {version:previous,resolvers,cacheHours}=change.parse(raw);
    this.commit(previous,{...this.registry.config,resolvers,cacheHours});
  }
  senders(raw:unknown) {
    const {version,senders}=z.strictObject({version:revision,senders:senderSelection}).parse(raw);
    this.commit(version,{...this.registry.config,senders});
  }
  options(raw:unknown) {
    const {version,id,values}=z.strictObject({version:revision,id:service.shape.id,
      values:z.record(z.string(),z.int())}).parse(raw);
    const next=structuredClone(this.registry.config);
    const instance=Object.hasOwn(next.providers,id) ? next.providers[id] : undefined;
    const controls=instance && this.registry.controls(instance.plugin);
    if (!instance || !controls || !Object.keys(values).length) throw new InputError('服务无可编辑参数。');
    for (const [key,value] of Object.entries(values)) {
      const control=controls[key];
      if (!Object.hasOwn(controls,key) || !control || value<control.min || value>control.max)
        throw new InputError('参数超出允许范围。');
      instance.options[key]=value;
    }
    this.commit(version,next);
  }
  service(raw:unknown) {
    const {id,action,endpoint,timeoutSeconds,tasks,version}=service.parse(raw);
    const next=structuredClone(this.registry.config);
    const existing=Object.hasOwn(next.providers,id) ? next.providers[id] : undefined;
    if (!httpPlugin || Object.hasOwn(Object.prototype,id) || (action==='add' ? !!existing : existing?.plugin!==httpPlugin))
      throw new InputError('服务名称已使用或不可修改。');
    if (action==='remove') {
      if (Object.values(next.resolvers).includes(id)) throw new InputError('请先切换或关闭使用该服务的解析器。');
      delete next.providers[id];
    } else {
      if (!tasks || !timeoutSeconds || (!existing && !endpoint))
        throw new InputError('请填写地址、超时时间和解析能力。');
      const options={endpoint:endpoint || existing?.options.endpoint,timeoutSeconds,tasks:[...new Set(tasks)]};
      for (const kind of ['image','detail'] as const) if (next.resolvers[kind]===id && !tasks.includes(kind))
        throw new InputError('请先切换使用该能力的解析器。');
      next.providers[id]={plugin:httpPlugin,options};
    }
    this.commit(version,next);
  }
}
