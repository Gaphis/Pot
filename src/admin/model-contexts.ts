import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { GateHistory, type Timeline } from '../harness/gate-history.js';
import { hash } from '../shared/storage.js';
import { openForMachine, sealForMachine } from './qq-login.js';

const envelope = z.strictObject({ scheme: z.enum(['dpapi','local-key']), sealed: z.base64().max(16384) });
const writeWarning = '模型上下文写入失败，请检查本机存储。';
const maxBytes = 10 * 1024 * 1024;

// Bind ciphertext to the account, conversation and role. The machine protector
// wraps only the installation key so saves never start a process per message.
export class ModelContexts {
  private key?: Buffer;
  private unavailable = false;
  private readonly active = new Map<string, GateHistory>();
  private readonly dirty = new Set<string>();
  private timer?: NodeJS.Timeout;
  private mediaTimer?: NodeJS.Timeout;
  private mediaAt = Infinity;
  private retryDelay = 3000;
  private writing = Promise.resolve();
  warning = '';

  constructor(private readonly folder: string, private readonly retentionDays: number) {
    if (!existsSync(folder)) return;
    try {
      if (!lstatSync(folder).isDirectory()) throw new Error('Invalid context directory');
      const cutoff = Date.now() - retentionDays * 86400000;
      for (const name of readdirSync(folder)) {
        if (!/^[a-f0-9]{64}\.bin$/.test(name)) continue;
        const file = join(folder,name);
        const stat = lstatSync(file);
        if (stat.isFile() && stat.mtimeMs < cutoff) rmSync(file);
      }
    } catch {
      this.warning = '过期模型上下文清理失败，请检查本机存储。';
    }
  }

  private unlock() {
    if (this.key || this.unavailable) return this.key;
    try {
      mkdirSync(this.folder, {recursive:true,mode:0o700});
      if (!lstatSync(this.folder).isDirectory()) throw new Error('Invalid context directory');
      const file = join(this.folder,'key.local.json');
      let key: Buffer;
      if (existsSync(file)) {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > 24576) throw new Error('Invalid protected key');
        key = openForMachine(envelope.parse(JSON.parse(readFileSync(file,'utf8'))));
      } else {
        key = randomBytes(32);
        writeFileSync(file, JSON.stringify(sealForMachine(key)), {mode:0o600,flag:'wx',flush:true});
      }
      if (key.length !== 32) throw new Error('Invalid key length');
      this.key = key;
    } catch {
      this.unavailable = true;
      this.warning = '模型上下文保护不可用，本次仅在内存保存。';
    }
    return this.key;
  }

  // Auxiliary calls (vision, retrieval, etc.) have no chat transcript. Give
  // their existing per-scope routing keys stable, opaque UUIDs across restarts.
  session(key: string) {
    const secret = this.unlock();
    if (!secret) return randomUUID();
    const bytes = createHmac('sha256',secret).update('Pot/route/v1\0').update(key).digest();
    bytes[6] = (bytes[6]! & 15) | 0x40;
    bytes[8] = (bytes[8]! & 63) | 0x80;
    const hex = bytes.toString('hex',0,16);
    return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
  }

  private path(id: string) { return join(this.folder,id+'.bin'); }

  open(group: string, role: Timeline) {
    const id = hash(JSON.stringify([group,role]));
    const current = this.active.get(id);
    if (current) return current;
    const key = this.unlock();
    const changed = (history: GateHistory) => {
      if (this.active.get(id) !== history) return;
      this.watchMedia(history);
      if (key) this.schedule(id, 3000);
    };
    let history: GateHistory | undefined;
    const file = this.path(id);
    if (key && existsSync(file)) {
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > maxBytes || stat.size < 29) throw new Error('Invalid snapshot');
        if (Date.now() - stat.mtimeMs > this.retentionDays * 86400000) {
          rmSync(file);
        } else {
          const bytes = readFileSync(file);
          const decipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
          decipher.setAAD(Buffer.from(id));
          decipher.setAuthTag(bytes.subarray(12,28));
          const data = Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]);
          history = new GateHistory(role,JSON.parse(data.toString('utf8')),changed);
        }
      } catch {
        this.warning = '部分模型上下文无法恢复，已为对应会话重新开始。';
      }
    }
    history ??= new GateHistory(role,undefined,changed);
    this.active.set(id,history);
    history.expireMedia();
    this.watchMedia(history);
    return history;
  }

  private watchMedia(history: GateHistory) {
    const at = history.nextMediaExpiry;
    if (at >= this.mediaAt) return;
    clearTimeout(this.mediaTimer);
    this.mediaAt = at;
    this.mediaTimer = setTimeout(() => {
      this.mediaAt = Infinity;
      for (const current of this.active.values()) {
        current.expireMedia();
        this.watchMedia(current);
      }
      if (this.dirty.size) void this.flush();
    }, Math.max(1,at-Date.now())).unref();
  }

  private schedule(id: string, delay: number) {
    this.dirty.add(id);
    this.timer ??= setTimeout(() => { void this.flush(); }, delay).unref();
  }

  forget(group: string) {
    for (const role of ['interest','main','mention']) {
      const id = hash(JSON.stringify([group,role]));
      this.active.delete(id);
      this.dirty.delete(id);
      try { rmSync(this.path(id),{force:true}); }
      catch { this.warning = '模型上下文删除失败，请检查本机文件权限。'; }
    }
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const ids = [...this.dirty];
    this.dirty.clear();
    this.writing = this.writing.then(async () => {
      let failed = false;
      for (const id of ids) {
        const history = this.active.get(id);
        if (!history || !this.key) continue;
        const file = this.path(id);
        const tmp = file+'.'+randomUUID()+'.tmp';
        try {
          const plain = Buffer.from(JSON.stringify(history.snapshot()));
          if (plain.length+28 > maxBytes) throw new Error('Oversize context');
          const iv = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm',this.key,iv);
          cipher.setAAD(Buffer.from(id));
          const encrypted = Buffer.concat([cipher.update(plain),cipher.final()]);
          await writeFile(tmp,Buffer.concat([iv,cipher.getAuthTag(),encrypted]),{flag:'wx',mode:0o600});
          // A permission change during write must never resurrect a deleted conversation.
          if (this.active.get(id) === history) renameSync(tmp,file);
        } catch {
          this.warning = writeWarning;
          if (this.active.get(id) === history) {
            failed = true;
            this.schedule(id, this.retryDelay);
          }
        } finally { await rm(tmp,{force:true}).catch(()=>{}); }
      }
      this.retryDelay = failed ? Math.min(60000, this.retryDelay * 2) : 3000;
      if (!failed && ids.length && !this.dirty.size && this.warning === writeWarning) {
        this.warning = '';
      }
    });
    return this.writing;
  }
}
