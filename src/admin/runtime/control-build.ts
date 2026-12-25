import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function controlVersion() {
  const hash=createHash('sha256');
  for (const path of ['../server.js','../launch.js','../pi-session.js','./control-build.js','./supervisor.js','./ipc.js']) {
    hash.update(path).update(readFileSync(new URL(path,import.meta.url)));
  }
  return hash.digest('hex');
}

function readSite() {
  const assets = new Map<string, { mime: string; content: Buffer }>();
  for (const [filename, mime] of [
    ['index.html', 'text/html'], ['pot.svg', 'image/svg+xml'], ['landscape.svg','image/svg+xml'],
    ...['app','workspace','components'].map(name => [name + '.css', 'text/css'] as const),
    ...['app', 'dom', 'client', 'connection', 'drawings', 'members', 'messages', 'panels', 'pi-login', 'schedules', 'usage',
      'stickers', 'navigation', 'dashboard', 'interest', 'reboot', 'archive', 'tools']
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
}
