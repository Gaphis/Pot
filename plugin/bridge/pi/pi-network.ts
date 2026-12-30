import { z } from 'zod';
import type { BridgeRegistry } from '../../../bridge/registry.js';
import { PiProvider } from './provider.js';
import { parsePiProxy, piProxyFile, readPiProxy } from './network.js';
import { atomicText } from '../../../shared/storage.js';
import { InputError } from '../../../shared/errors.js';

const schema=z.strictObject({previous:z.string().max(512).nullable(),proxy:z.string().max(512)});

export class PiNetwork {
  private saved=readPiProxy();
  private readonly initial=this.saved;
  constructor(private readonly bridges?:Pick<BridgeRegistry,'connection'>) {}

  // A supervisor recovery reuses the same launch environment. Only an
  // installed replacement can report a newly applied proxy.
  get active() {
    if (!this.bridges) return this.initial;
    const provider=this.bridges.connection('pi');
    return provider instanceof PiProvider ? provider.proxy : null;
  }

  snapshot() {
    return {active:this.active,saved:this.saved};
  }

  save(body:unknown) {
    const {previous,proxy}=schema.parse(body);
    let next:string;
    try { next=parsePiProxy(proxy); }
    catch { throw new InputError('请填写 HTTP(S) 代理地址，不含账号、密码、路径或查询参数。'); }
    const current=readPiProxy();
    this.saved=current;
    if (current!==previous) throw new InputError('Pi 网络配置已更改，请刷新后重试。');
    atomicText(piProxyFile,JSON.stringify({proxy:next})+'\n');
    this.saved=next;
  }
}
