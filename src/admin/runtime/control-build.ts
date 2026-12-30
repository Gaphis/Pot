import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const controlFiles=['../server.js','../control-auth.js','../launch.js','../pi-session.js','../process-tree.js','../../plugin/bridge/pi/network.js',
  '../../plugin/bridge/pi/pi-session.js','../../plugin/bridge/pi/environment.js','../../shared/bridge-env.js',
  './control-build.js','./supervisor.js','./ipc.js'];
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

function readSite() {
  const assets = new Map<string, { mime: string; content: Buffer }>();
  for (const [filename, mime] of [
    ['index.html', 'text/html'], ['pot.svg', 'image/svg+xml'], ['landscape.svg','image/svg+xml'],
    ...['app','workspace','components'].map(name => [name + '.css', 'text/css'] as const),
    ...['app', 'dom', 'access', 'client', 'connection', 'drawings', 'members', 'messages', 'trace-export', 'panels', 'pi-login', 'bridges', 'schedules', 'usage',
      'stickers', 'navigation', 'dashboard', 'interest', 'reboot', 'archive', 'tools', 'content', 'features']
      .map(name => [name + '.js', 'text/javascript'] as const),
  ] as const) {
    assets.set(filename === 'index.html' ? '/' : '/' + filename, {
      mime, content: readFileSync(new URL('../web/' + filename, import.meta.url)),
    });
  }
  const hash=createHash('sha256');
  for (const [path,asset] of assets) hash.update(path).update(asset.content);
  return {assets,version:hash.digest('hex')};
}

// Load a complete web bundle or keep serving the previous one. Parent code
// and the IPC contract cannot be reloaded by forking a new child.
export class ControlBuild {
  private readonly version=controlVersion();
  site=readSite();

  refresh() {
    try {
      if (this.version!==controlVersion()) return false;
      this.site=readSite();
      return true;
    } catch { return false; }
  }

  async replacementReady() {
    try {
      const revision=controlVersion(replacementFiles);
      const site=readSite().version;
      const signal=AbortSignal.timeout(8000);
      const paths=replacementFiles.map(path=>fileURLToPath(new URL(path,import.meta.url)));
      await run(process.execPath,[
        '--experimental-vm-modules',fileURLToPath(new URL('./check-modules.js',import.meta.url)),...paths,
      ],{signal,windowsHide:true,env:controlEnvironment()});
      // A second build during validation invalidates this handover.
      return revision===controlVersion(replacementFiles) && site===readSite().version;
    } catch { return false; }
  }
}
