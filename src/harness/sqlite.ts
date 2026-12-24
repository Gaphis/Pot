import type { DatabaseSync } from 'node:sqlite';

// Keep the module type-only so read-only hosts can still run without SQLite.
// Acknowledged timers and grants must survive a power failure.
export function configureDatabase(db: DatabaseSync, durability: 'FULL' | 'NORMAL' = 'FULL') {
  db.exec(`PRAGMA busy_timeout=2000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=${durability};
    PRAGMA secure_delete=ON;`);
}
