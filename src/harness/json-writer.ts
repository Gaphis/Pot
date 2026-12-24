import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';

/** One writer per file. The first change fixes the deadline even under steady traffic. */
export class JsonWriter {
  private timer?: NodeJS.Timeout;
  private revision = 0;
  private saved = 0;
  private tail = Promise.resolve();
  private failed = false;

  constructor(private readonly file: string, private readonly snapshot: () => unknown,
      private readonly status: (failed: boolean) => void) {}

  changed() {
    this.revision++;
    this.schedule();
  }

  private schedule() {
    this.timer ??= setTimeout(() => { void this.flush(); }, this.failed ? 5000 : 1000).unref();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const through = this.revision;
    this.tail = this.tail.then(async () => {
      if (through <= this.saved) return;
      const version = this.revision;
      const tmp = this.file + '.' + randomUUID() + '.tmp';
      try {
        const body = JSON.stringify(this.snapshot()) + '\n';
        await writeFile(tmp,body,{flag:'wx',mode:0o600,flush:true});
        await rename(tmp,this.file);
        this.saved = version;
        if (this.failed) this.status(false);
        this.failed = false;
      } catch {
        await rm(tmp,{force:true}).catch(()=>{});
        if (!this.failed) this.status(true);
        this.failed = true;
        this.schedule();
      }
    });
    return this.tail;
  }
}
