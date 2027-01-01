import { createHash } from 'node:crypto';
import { execFile,execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const controlFiles=['../server.js','../control-auth.js','../launch.js','../pi-session.js','../process-tree.js','../../plugin/bridge/pi/network.js',
  '../../plugin/bridge/pi/pi-session.js','../../plugin/bridge/pi/environment.js','../../shared/bridge-env.js',
  './control-build.js','./check-modules.js','./supervisor.js','./ipc.js'];
const replacementFiles=[...controlFiles,'./worker.js','./bot.js','./cleanup.js'];

const run=promisify(execFile);

export function controlEnvironment(env:NodeJS.ProcessEnv=process.env) {
  return {PATH:env.PATH,SystemRoot:env.SystemRoot,TEMP:env.TEMP,TMP:env.TMP};
}

function controlVersion(files=controlFiles) {
  const hash=createHash('sha256');
  for (const path of files) {
    hash.update(path).update(readFileSync(new URL(path,import.meta.url)));
  }
  return hash.digest('hex');
}

const types=new Map([['html','text/html'],['css','text/css'],['svg','image/svg+xml'],['js','text/javascript']]);
export function readSite(previous?:string) {
  const assets = new Map<string, { mime: string; content: Buffer }>();
  const files=JSON.parse(readFileSync(new URL('../web/manifest.json',import.meta.url),'utf8'));
  if (!Array.isArray(files) || new Set(files).size!==files.length || !files.includes('index.html'))
    throw Error('Invalid web manifest.');
  for (const filename of files) {
    if (typeof filename!=='string' || !/^[a-zA-Z0-9_-]+\.(html|css|js|svg)$/.test(filename))
      throw Error('Invalid web asset.');
    const mime=types.get(filename.split('.')[1]!)!;
    assets.set(filename === 'index.html' ? '/' : '/' + filename, {
      mime, content: readFileSync(new URL('../web/' + filename, import.meta.url)),
    });
  }
  const hash=createHash('sha256');
  for (const [path,asset] of assets) hash.update(path).update(asset.content);
  const version=hash.digest('hex');
  if (version!==previous) {
    const sources=Object.fromEntries([...assets].map(([path,asset])=>
      [path,asset.mime==='image/svg+xml'?'':asset.content.toString('utf8')]));
    execFileSync(process.execPath,[
      '--experimental-vm-modules',fileURLToPath(new URL('./check-modules.js',import.meta.url)),'--site',
    ],{input:JSON.stringify(sources),timeout:8000,windowsHide:true,env:controlEnvironment(),stdio:['pipe','ignore','pipe']});
  }
  return {assets,version};
}

// Load a complete web bundle or keep serving the previous one. Parent code
// and the IPC contract cannot be reloaded by forking a new child.
export class ControlBuild {
  private readonly version=controlVersion();
  site:ReturnType<typeof readSite>;

  constructor(private readonly apiOnly=false) {
    if (apiOnly) {
      this.site={assets:new Map(),version:'api-only'};
      return;
    }
    try {
      this.site=readSite();
    } catch {
      // Keep authenticated API and Worker supervision available during a partial deployment.
      console.warn('管理台页面资源不完整，管理 API 仍可使用。');
      this.site={assets:new Map(),version:'unavailable'};
    }
  }

  refresh() {
    try {
      if (this.version!==controlVersion()) return false;
    } catch { return false; }
    try {
      if (!this.apiOnly) this.site=readSite(this.site.version);
      return true;
    } catch {
      // An incomplete first deployment has no previous bundle to protect.
      return this.site.version==='unavailable';
    }
  }

  async replacementReady() {
    try {
      const revision=controlVersion(replacementFiles);
      const site=this.apiOnly ? this.site.version : readSite(this.site.version).version;
      const signal=AbortSignal.timeout(8000);
      const paths=replacementFiles.map(path=>fileURLToPath(new URL(path,import.meta.url)));
      await run(process.execPath,[
        '--experimental-vm-modules',fileURLToPath(new URL('./check-modules.js',import.meta.url)),...paths,
      ],{signal,windowsHide:true,env:controlEnvironment()});
      // A second build during validation invalidates this handover.
      return revision===controlVersion(replacementFiles) && (this.apiOnly || site===readSite(site).version);
    } catch { return false; }
  }
}
