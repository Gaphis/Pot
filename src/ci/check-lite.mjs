import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pdf, zip } from '../tests/document-fixtures.mjs';

// Resolve imports from an actual installation, never the development tree.
const dir = mkdtempSync(join(tmpdir(), 'pot-lite-'));
try {
  const file = fileURLToPath(new URL('../../bin/pot-lite.tar.gz', import.meta.url));
  execFileSync('tar', ['-xzf', file, '-C', dir]);
  const { extractDocument } = await import(pathToFileURL(join(dir,'bin/harness/documents/extract.js')));
  const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body><w:p><w:r><w:t>Pot lite</w:t></w:r></w:p></w:body></w:document>';
  for (const [format,bytes] of [['pdf',pdf('Pot lite')],['docx',zip([['word/document.xml',xml]])]]) {
    assert.match(await extractDocument(bytes,format,AbortSignal.timeout(10000)),/Pot lite/);
  }
} finally {
  rmSync(dir,{recursive:true,force:true});
}
