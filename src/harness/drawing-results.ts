import { createHash } from 'node:crypto';
import { BridgeError } from '../bridge/protocol.js';
import type { DrawingRequest } from './commands.js';

type Owner = Pick<DrawingRequest, 'groupId' | 'userId'>;
const maxBytes = 32 * 1024 * 1024;
const maxAge = 60 * 60_000;

export interface DrawingIssue {
  id: string;
  groupId: string;
  stage: 'reference' | 'render' | 'caption' | 'delivery' | 'retrieve';
  code: string;
  retained: boolean;
}

const digest = (...keys: string[]) =>
  createHash('sha256').update(JSON.stringify(keys)).digest('hex');
const owner = (request: Owner) => digest(request.groupId, request.userId);
const known = /^(?:QQ_(?:SEND(?:_\d{1,10})?|DENIED|REPLY_EXPIRED|UPLOAD|IMAGE_SIZE|MEDIA)|ONEBOT_(?:TIMEOUT|DISCONNECTED|SEND)|DRAW_(?:FAILED|FORMAT|REFUSED|SIZE|TOOL_FAILED|NO_IMAGE|UNAVAILABLE)|TIMEOUT|BRIDGE_EXIT|CANCELLED|RATE_LIMITED|AUTH_FAILED)$/;

// Never keep a prompt, original reference, token or error message. Even after
// an ambiguous transport failure only the author can request another send.
export class DrawingResults {
  private entries: {
    groupId: string; owner: string; named: boolean; image: Buffer; expires: number; id: string;
  }[] = [];
  private cleanup?: NodeJS.Timeout;

  constructor(private readonly report: (event: DrawingIssue) => void = () => {}) {}

  issue(request: DrawingRequest, stage: DrawingIssue['stage'], error: unknown, image?: Buffer) {
    const id = digest(request.groupId, request.messageId).slice(0, 12);
    const code = error instanceof BridgeError && known.test(error.code) ? error.code : 'DRAW_FAILED';
    const retained = !!image && image.length <= maxBytes;
    if (image && retained) {
      this.entries.push({ groupId: request.groupId, owner: owner(request), named: !!request.model,
        image, expires: Date.now() + maxAge, id });
      this.prune();
    }
    this.report({id, groupId: request.groupId, stage, code, retained});
  }

  private prune() {
    clearTimeout(this.cleanup);
    let bytes = this.entries.reduce((n,e) => n + e.image.length, 0);
    while (this.entries.length && (this.entries[0]!.expires <= Date.now() ||
      bytes > maxBytes || this.entries.length > 32)) {
      bytes -= this.entries.shift()!.image.length;
    }
    if (this.entries.length) {
      this.cleanup = setTimeout(() => this.prune(), this.entries[0]!.expires - Date.now()).unref();
    }
  }

  withdraw(group:string,messageId:string) {
    const id=digest(group,messageId).slice(0,12);
    this.entries=this.entries.filter(e=>e.groupId!==group || e.id!==id);
    this.prune();
  }

  forget(matches: (id: string) => boolean) {
    this.entries = this.entries.filter(e => !matches(e.groupId));
    this.prune();
  }

  async retrieve(request: Owner, registered: boolean, send: (image: Buffer) => Promise<void>) {
    this.prune();
    const key = owner(request);
    const entry = this.entries.find(e => e.owner === key && (!e.named || registered));
    if (!entry) return false;
    try {
      await send(entry.image);
    } catch (err) {
      this.report({ stage:'retrieve', groupId:request.groupId, id:entry.id, retained:this.entries.includes(entry),
        code:err instanceof BridgeError && known.test(err.code) ? err.code : 'DRAW_FAILED' });
      throw err;
    }
    this.entries = this.entries.filter(e => e !== entry);
    this.prune();
    return true;
  }
}
