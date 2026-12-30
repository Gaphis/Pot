import { z } from 'zod';
import { parsePiProxy, piProxyFile, readPiProxy } from './network.js';
import { atomicText } from '../../../shared/storage.js';
import { InputError } from '../../../shared/errors.js';

const schema=z.strictObject({previous:z.string().max(512).nullable(),proxy:z.string().max(512)});

export class PiNetwork {
  active=readPiProxy();
  applied() { this.active=this.saved=readPiProxy(); }
  private saved=this.active;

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
