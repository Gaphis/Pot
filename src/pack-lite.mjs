// Assemble the portable host from the existing locked installation. No second npm install.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const stage = mkdtempSync('tmp/host-');
try {
  for (const path of [
    'start.sh',
    'bin/admin', 'bin/harness', 'bin/plugin/onebot11', 'bin/plugin/qq', 'bin/plugin/comfyui', 'bin/bridge/protocol.js', 'bin/bridge/image-file.js',
    'bin/network', 'bin/shared', 'config/harness.defaults.json',
  ]) {
    cpSync(path, stage + '/' + path, { recursive: true });
  }
  writeFileSync(stage + '/bin/package.json', '{"private":true,"type":"module"}\n');
  // Zod uses the ESM export and ws loads a CommonJS implementation from its ESM wrapper.
  const wasm = ['@emnapi/runtime','tslib'].filter(name=>existsSync('bin/node_modules/'+name));
  // Include each installed document parser's runtime closure. PDF.js also
  // uses an optional platform-specific canvas implementation on Node.
  const parsers = new Set();
  function include(name) {
    if (parsers.has(name)) return;
    parsers.add(name);
    const pkg = JSON.parse(readFileSync('bin/node_modules/' + name + '/package.json','utf8'));
    for (const child of Object.keys(pkg.dependencies ?? {})) include(child);
    for (const child of Object.keys(pkg.optionalDependencies ?? {}))
      if (existsSync('bin/node_modules/' + child + '/package.json')) include(child);
  }
  for (const root of ['saxes','yauzl','pdfjs-dist']) include(root);
  for (const dep of [...parsers, 'ws', 'zod', 'sharp', '@img', 'semver', 'detect-libc', ...wasm, '@mixmark-io/domino', 'silk-wasm', 'https-proxy-agent', 'agent-base', 'proxy-agent-negotiate', 'debug', 'ms',
    '@tencent-connect/qqbot-connector', 'qrcode-terminal', 'uqr']) {
    const from = 'bin/node_modules/' + dep;
    cpSync(from, stage + '/' + from, {
      recursive: true,
      filter: file => !/\.d\.(ts|cts)$|\.map$/.test(file)
        && !(dep === 'zod' && /[/\\](src|v3)$|\.cjs$/.test(file)),
    });
  }
  execFileSync('tar', ['-czf', 'bin/pot-lite.tar.gz', '-C', stage, 'start.sh', 'bin', 'config'], { stdio: 'inherit' });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
