import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SourceTextModule } from 'node:vm';

// Parse the emitted ES modules in a single disposable process. Never evaluate
// them: top-level code could read credentials, bind a port or start a new bot.
// Static local dependencies are part of the build. Dynamic entries such as
// the Worker and its bot composition are supplied explicitly by Control.
const visited = new Set<string>();
function check(url: URL) {
  if (visited.has(url.href)) return;
  visited.add(url.href);
  const mod = new SourceTextModule(readFileSync(url,'utf8'), {identifier:url.href});
  for (const specifier of mod.dependencySpecifiers) {
    if (specifier.startsWith('./') || specifier.startsWith('../')) check(new URL(specifier,url));
  }
}

for (const entry of process.argv.slice(2)) check(pathToFileURL(entry));
