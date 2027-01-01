import { parentPort,workerData } from 'node:worker_threads';
import { z } from 'zod';
import { InputError } from '../shared/errors.js';
import { openReadOnly } from './sqlite.js';
import { groupUsage,usageReport } from './usage-report.js';

export type LedgerQuery = {groupId:string} | {body:unknown;exporting:boolean;warning:string};

// Long scans run on a read-only connection. The writer can commit new
// requests while this reader sees a consistent SQLite snapshot.
const {file,query}=workerData as {file:string;query:LedgerQuery};
try {
  const db=openReadOnly(file);
  try {
    db.exec('BEGIN');
    const data='groupId' in query ? groupUsage(db,query.groupId) :
      usageReport(db,query.body,query.exporting,query.warning);
    parentPort!.postMessage({data});
  } finally {
    db.close();
  }
} catch (error) {
  parentPort!.postMessage({error:error instanceof InputError ? error.message :
    error instanceof z.ZodError ? '输入格式有误。' : undefined});
}
