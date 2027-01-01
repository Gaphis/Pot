import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

// Validate the exact bytes the server will publish, without evaluating scripts
// or resolving a missing manifest entry against the filesystem.
function checkSite() {
  const {createDocument}=createRequire(import.meta.url)('@mixmark-io/domino') as {
    createDocument(html:string):Document;
  };
  const assets:Record<string,string>=JSON.parse(readFileSync(0,'utf8'));
  const visited=new Set<string>();
  const origin='http://localhost';
  function visit(ref:string,base:string) {
    const url=new URL(ref,base);
    const path=url.pathname;
    if (url.origin!==origin || url.search || !Object.hasOwn(assets,path))
      throw Error('Missing web dependency: '+path);
    if (visited.has(path)) return;
    visited.add(path);
    const source=assets[path]!;
    if (path.endsWith('.js')) {
      const mod=new SourceTextModule(source,{identifier:url.href});
      for (const specifier of mod.dependencySpecifiers) visit(specifier,url.href);
    } else if (path.endsWith('.css')) {
      for (const match of source.matchAll(/@import\s+(?:url\(\s*)?["']?([^"'\s)]+)["']?/gi))
        visit(match[1]!,url.href);
    }
  }
  const doc=createDocument(assets['/']!);
  for (const node of doc.querySelectorAll('script[src],link[href],img[src]'))
    visit(node.getAttribute('src') ?? node.getAttribute('href')!,origin);
}

const entries=process.argv.slice(2);
if (entries[0]==='--site') checkSite();
else for (const entry of entries) check(pathToFileURL(entry));
