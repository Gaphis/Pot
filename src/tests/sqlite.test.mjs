import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const moduleUrl = new URL('../../bin/harness/sqlite.js', import.meta.url).href;
const warning = 'SQLite is an experimental feature and might change at any time';

// Use a fresh process: the built-in module only warns the first time it loads.
function run(t, script, flags = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'pot-sqlite-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const result = spawnSync(process.execPath, [...flags,'--input-type=module','-e', script], {
    cwd, encoding:'utf8', timeout:5000, env:{...process.env,NODE_OPTIONS:'',NODE_NO_WARNINGS:'0'},
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stderr;
}

test('opening a Pot database only silences the initial SQLite status warning',t=>{
  const stderr=run(t,`
    import assert from 'node:assert/strict';
    const emit=process.emitWarning;
    const {openDatabase}=await import('${moduleUrl}');
    assert.equal(process.emitWarning,emit);
    const db=openDatabase('test.sqlite');
    assert.equal(process.emitWarning,emit);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous,2);
    assert.throws(()=>db.exec('SELECT * FROM missing_table'),/no such table/);
    db.close();
    const normal=openDatabase('test.sqlite','NORMAL');
    assert.equal(normal.prepare('PRAGMA synchronous').get().synchronous,1);
    normal.close();
    assert.throws(()=>openDatabase('missing/database.sqlite'));
    process.emitWarning('unrelated diagnostic','ExperimentalWarning');
    process.emitWarning('another diagnostic','Warning');
  `);
  assert.ok(!stderr.includes(warning));
  assert.match(stderr,/ExperimentalWarning: unrelated diagnostic/);
  assert.match(stderr,/Warning: another diagnostic/);
});

test('trace-warnings keeps the same SQLite diagnostic as a direct import on this Node version',t=>{
  const flags=['--trace-warnings'];
  const baseline=run(t,"await import('node:sqlite');",flags);
  const stderr=run(t,`const {openDatabase}=await import('${moduleUrl}'); openDatabase('trace.sqlite').close();`,flags);
  assert.equal(stderr.includes(warning),baseline.includes(warning));
});
