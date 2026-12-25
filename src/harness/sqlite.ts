import { chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';

const requireBuiltin = createRequire(import.meta.url);
let Database: typeof DatabaseSync | undefined;

function loadDatabase(): typeof DatabaseSync {
  if (Database) return Database;
  // Node 22 emits this one uncoded warning synchronously on first import.
  // Keep --trace-warnings useful and restore the hook before opening any DB.
  const emit = process.emitWarning;
  try {
    if (!('traceProcessWarnings' in process && process.traceProcessWarnings)) {
      process.emitWarning = (...args: unknown[]) => {
        if (args[1] === 'ExperimentalWarning' &&
            args[0] === 'SQLite is an experimental feature and might change at any time') return;
        Reflect.apply(emit, process, args);
      };
    }
    const sqlite: typeof import('node:sqlite') = requireBuiltin('node:sqlite');
    Database = sqlite.DatabaseSync;
    return Database;
  } finally {
    process.emitWarning = emit;
  }
}

export function openReadOnly(file: string) {
  const DatabaseSync = loadDatabase();
  return new DatabaseSync(file,{readOnly:true});
}

export function openDatabase(file: string, durability: 'FULL' | 'NORMAL' = 'FULL') {
  const DatabaseSync = loadDatabase();
  const db = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    configureDatabase(db, durability);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Acknowledged timers and grants must survive a power failure.
export function configureDatabase(db: DatabaseSync, durability: 'FULL' | 'NORMAL' = 'FULL') {
  db.exec(`PRAGMA busy_timeout=2000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=${durability};
    PRAGMA secure_delete=ON;`);
}
