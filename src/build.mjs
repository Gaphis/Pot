import { cp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { copyFileSync, readdirSync, renameSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    const args = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
      dev ? '--include=dev' : '--omit=dev'];
    // npm.cmd needs a shell. Only fixed build flags enter its command line.
    if (process.platform === 'win32') run('npm ' + args.join(' '), [], { cwd: dir, shell:true });
    else run('npm', args, { cwd: dir });
    writeFileSync(stamp, lock);
  }
}

// Windows Node 24.13 can abort or silently leave stale files in the
// synchronous recursive fs paths when the checkout contains Unicode.
const stage = 'tmp/bridge';
const output = 'bin';
const check = process.argv.includes('--typecheck');
prepare(stage, true);
await rm(stage + '/src', { force: true, recursive: true });
for (const part of ['bridge', 'harness', 'admin', 'network', 'shared']) await cp('src/' + part, stage + '/src/' + part, { recursive: true });
for (const name of ['onebot11', 'qq', 'comfyui', 'content', 'providers', 'bridge']) await cp('plugin/' + name, stage + '/src/plugin/' + name, { recursive: true });
// Discover only trusted, compiled plugins. Runtime config cannot import a module.
const plugins=readdirSync('plugin/content').sort().filter(id=>
  /^[a-z][a-z0-9-]*$/.test(id) && existsSync('plugin/content/'+id+'/index.ts'));
writeFileSync(stage+'/src/plugin/content/catalog.ts',
  plugins.map((id,i)=>"import p"+i+" from './"+id+"/index.js';").join('\n')+
  '\nexport const catalog=['+plugins.map((_,i)=>'p'+i).join(',')+'];\n');
// Metadata and bridge adapters use isolated entry points. Loading the Pi
// bridge does not execute the host's document parsers or transport plugins.
function contentCatalog(name,entry,variable,type,contract,folder='content') {
  const installed=readdirSync('plugin/'+folder).sort().filter(id=>
    /^[a-z][a-z0-9-]*$/.test(id) && existsSync('plugin/'+folder+'/'+id+'/'+entry+'.ts'));
  writeFileSync(stage+'/src/plugin/'+folder+'/'+name+'.ts',
    "import type { "+type+" } from '"+contract+"';\n"+
    installed.map((id,i)=>"import p"+i+" from './"+id+"/"+entry+".js';").join('\n')+
    '\nexport const '+variable+':readonly '+type+'[]=['+installed.map((_,i)=>'p'+i).join(',')+'];\n');
}
contentCatalog('catalog','index','bridgePlugins','BridgePlugin','../../shared/bridge-contract.js','bridge');
contentCatalog('drawing-catalog','draw','drawingAdapters','DrawingAdapter','../../bridge/provider-plugin.js','providers');
contentCatalog('search-catalog','search','searchAdapters','SearchAdapter','../../bridge/provider-plugin.js','providers');
contentCatalog('search-profiles','profile','searchProfiles','SearchProfile','../../shared/search-plugin.js','providers');
contentCatalog('services','index','services','ServicePlugin','../../harness/service-plugin.js','providers');
contentCatalog('manifests','manifest','manifests','ContentManifest','../../harness/content/manifest.js');
contentCatalog('vision-adapters','bridge','visionAdapters','VisionAdapter','../../bridge/provider-plugin.js');
contentCatalog('vision-catalog','vision','visionFactories','VisionFactory','../../harness/models/vision.js');
contentCatalog('speech-catalog','speech','speechAdapters','SpeechAdapter','../../shared/speech-plugin.js');
copyFileSync('config/tsconfig.json', stage + '/tsconfig.json');
const compiled=stage+'/compiled';
if (!check) await rm(compiled,{recursive:true,force:true});
run(process.execPath, [stage + '/node_modules/typescript/bin/tsc', '-p', stage, ...(check ? ['--noEmit'] : ['--outDir',compiled])]);
if (!check) {
  // Validate service IDs, settings ownership and defaults before publishing the build.
  await import('../'+compiled+'/harness/service-catalog.js');
  await cp('src/admin/web', compiled + '/admin/web', { recursive: true });
  const web=compiled+'/admin/web';
  const assets=readdirSync(web,{withFileTypes:true})
    .filter(file=>file.isFile() && /^[a-zA-Z0-9_-]+\.(html|css|js|svg)$/.test(file.name))
    .map(file=>file.name).sort();
  writeFileSync(web+'/manifest.json',JSON.stringify(assets)+'\n');
  const {readSite}=await import('../'+compiled+'/admin/runtime/control-build.js');
  readSite();
  await cp('src/bridge/web', compiled + '/bridge/web', { recursive: true });
  copyFileSync('src/bridge/check-deepseek.mjs', compiled + '/bridge/check-deepseek.mjs');
  prepare(output, false);
  // Replace generated directories only after successful compilation. Never
  // merge removed workers, plugin entrypoints or web assets into a new build.
  const backup=stage+'/previous';
  await rm(backup,{recursive:true,force:true});
  mkdirSync(backup);
  const moved=[];
  const move=(from,to)=>{ renameSync(from,to); moved.push([from,to]); };
  try {
    for (const name of ['bridge','harness','admin','network','shared','plugin']) {
      const target=output+'/'+name;
      if (existsSync(target)) move(target,backup+'/'+name);
      move(compiled+'/'+name,target);
    }
  } catch (error) {
    for (const [from,to] of moved.reverse()) renameSync(to,from);
    throw error;
  }
  await rm(backup,{recursive:true,force:true});
  const { initLocalConfig } = await import('../bin/harness/config.js');
  initLocalConfig('config');
}
