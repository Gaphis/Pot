import { lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { InputError } from './errors.js';
import { atomicText } from './storage.js';

type Document = Record<string, unknown>;

interface Change<T> {
  previous: T;
  current: T;
  read: (disk: Document) => T;
  patch: (disk: Document) => void;
  apply: () => void;
  conflict: string;
  diskConflict?: string;
}

// Only the requested slice is compared and written. Preserve unrelated disk
// edits, never serialize the running config (persona, transient model routes).
export function updateConfig<T>(file: string | undefined, change: Change<T>) {
  if (!file || !lstatSync(file,{throwIfNoEntry:false})?.isFile())
    throw new InputError('当前没有可写的本机配置文件。');
  if (!isDeepStrictEqual(change.previous,change.current)) throw new InputError(change.conflict);
  const disk = JSON.parse(readFileSync(file,'utf8'));
  if (!disk || typeof disk!=='object' || Array.isArray(disk)) throw new InputError('本机配置格式错误。');
  if (!isDeepStrictEqual(change.read(disk),change.previous))
    throw new InputError(change.diskConflict ?? change.conflict);
  change.patch(disk);
  atomicText(file,JSON.stringify(disk,null,2)+'\n');
  change.apply();
}
