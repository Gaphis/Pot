import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const run = (command, args, options = {}) =>
  execFileSync(command, args, { stdio: 'inherit', ...options });

const checkout = 'src/upstream/pi';
const pin = json('config/pi.lock.json');
const sdk = '@earendil-works/pi-ai';
const agent = '@earendil-works/pi-coding-agent';
const version = json('config/package.json').dependencies[sdk];
if (pin.tag !== 'v' + version || [sdk,agent].some(name=>json('config/package.json').dependencies[name]!==version ||
    json('config/package-lock.json').packages['node_modules/' + name].version !== version)) {
  throw new Error('Pi source tag, CLI and locked SDK versions must match.');
}
if (process.argv.includes('--fetch-pi') && !existsSync(checkout)) {
  run('git', ['clone', '--depth', '1', '--branch', pin.tag, pin.repository, checkout]);
}
if (existsSync(checkout)) {
  const head = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head !== pin.commit || json(checkout + '/packages/ai/package.json').version !== version) {
    throw new Error(`Expected Pi ${pin.tag} at ${pin.commit}, found ${head}. Checkout left unchanged.`);
  }
}

// Stage the npm project outside src so emitted JS can be deployed with runtime dependencies alone.
function prepare(dir, dev) {
  mkdirSync(dir, { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) copyFileSync('config/' + file, dir + '/' + file);
  const stamp = dir + '/node_modules/.pot-lock';
  const lock = read(dir + '/package-lock.json');
  const installed = [sdk,agent].map(name=>`${dir}/node_modules/${name}/package.json`);
  if (!existsSync(stamp) || read(stamp) !== lock ||
      installed.some(path=>!existsSync(path)||json(path).version!==version) || process.argv.includes('--ci')) {
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
      dev ? '--include=dev' : '--omit=dev'], { cwd: dir, shell: process.platform === 'win32' });
    writeFileSync(stamp, lock);
  }
}

const stage = 'tmp/bridge';
const output = 'bin';
const check = process.argv.includes('--typecheck');
prepare(stage, true);
rmSync(stage + '/src', { force: true, recursive: true });
for (const part of ['bridge', 'harness', 'admin', 'network', 'shared']) cpSync('src/' + part, stage + '/src/' + part, { recursive: true });
for (const name of ['onebot11', 'qq', 'comfyui']) cpSync('plugin/' + name, stage + '/src/plugin/' + name, { recursive: true });
copyFileSync('config/tsconfig.json', stage + '/tsconfig.json');
run(process.execPath, [stage + '/node_modules/typescript/bin/tsc', '-p', stage, ...(check ? ['--noEmit'] : [])]);
if (!check) {
  prepare(output, false);
  const { initLocalConfig } = await import('../bin/harness/config.js');
  initLocalConfig('config');
  cpSync('src/admin/web', output + '/admin/web', { recursive: true });
  cpSync('src/bridge/web', output + '/bridge/web', { recursive: true });
  copyFileSync('src/bridge/check-deepseek.mjs', output + '/bridge/check-deepseek.mjs');
}
