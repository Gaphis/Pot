import { rm } from 'node:fs/promises';
// Assemble the portable host from the existing locked installation. No second npm install.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
function hostFile(file) {
  const path=file.replaceAll('\\','/');
  if (/^bin\/plugin\/bridge\/[\w-]+\/worker(?:\/|$)/.test(path)) return false;
  if (path.startsWith('bin/plugin/providers/'))
    return !/\/(draw|search|drawing-catalog|search-catalog)\.js$/.test(path);
  if (path.startsWith('bin/plugin/content/'))
    return !/\/(bridge|speech|vision-adapters|speech-catalog)\.js$/.test(path);
  return true;
}

const launchers = ['start.sh','start.cmd','start.ps1','start.mjs'];
const stage = mkdtempSync('tmp/host-');
try {
  for (const path of [
    ...launchers,
    'bin/admin', 'bin/harness', 'bin/plugin/onebot11', 'bin/plugin/qq', 'bin/plugin/comfyui', 'bin/plugin/content', 'bin/plugin/providers', 'bin/bridge/protocol.js', 'bin/bridge/image-file.js',
    'bin/plugin/bridge','bin/bridge/jsonl-bridge.js','bin/bridge/supervisor.js','bin/bridge/transport','bin/bridge/registry.js',
    'bin/network', 'bin/shared', 'config/harness.defaults.json',
  ]) {
    cpSync(path,stage+'/'+path,{
      recursive:true,
      // The Lite host uses a separate Pi bridge. Keep only host-side entries
      // and metadata, never orphaned adapter imports into the missing SDK.
      filter:hostFile,
    });
  }
  writeFileSync(stage + '/bin/package.json', '{"private":true,"type":"module"}\n');
  // Zod uses the ESM export and ws loads a CommonJS implementation from its ESM wrapper.
  const wasm = ['@emnapi/runtime','tslib'].filter(name=>existsSync('bin/node_modules/'+name));
  // The document worker extracts text only. Follow required dependencies
  // without pulling in PDF.js's optional Canvas renderer and native binaries.
  const parsers = new Set();
  function include(name) {
    if (parsers.has(name)) return;
    parsers.add(name);
    const pkg = JSON.parse(readFileSync('bin/node_modules/' + name + '/package.json','utf8'));
    for (const child of Object.keys(pkg.dependencies ?? {})) include(child);
  }
  for (const root of ['saxes','yauzl','pdfjs-dist','@earendil-works/pi-mcp','undici']) include(root);
  for (const dep of [...parsers, 'ws', 'zod', 'sharp', '@img', 'semver', 'detect-libc', ...wasm, '@mixmark-io/domino', 'silk-wasm', 'https-proxy-agent', 'agent-base', 'proxy-agent-negotiate', 'debug', 'ms',
    '@tencent-connect/qqbot-connector', 'qrcode-terminal', 'uqr']) {
    const from = 'bin/node_modules/' + dep;
    cpSync(from, stage + '/' + from, {
      recursive: true,
      verbatimSymlinks: true,
      filter: file => !file.replaceAll('\\','/').endsWith('/node_modules/.bin')
        && !/\.d\.(ts|cts)$|\.map$/.test(file)
        && !(dep === 'zod' && /[/\\](src|v3)$|\.cjs$/.test(file)),
    });
  }
  execFileSync('tar', ['-czf', 'bin/pot-lite.tar.gz', '-C', stage, ...launchers, 'bin', 'config'], { stdio: 'inherit' });
} finally {
  await rm(stage, { recursive: true, force: true });
}
