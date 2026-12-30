import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readlinkSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, isAbsolute, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pdf, zip } from '../tests/document-fixtures.mjs';

// Resolve imports from an actual installation, never the development tree.
const dir = mkdtempSync(join(tmpdir(), 'pot-lite-'));
try {
  const file = fileURLToPath(new URL('../../bin/pot-lite.tar.gz', import.meta.url));
  execFileSync('tar', ['-xzf', file, '-C', dir]);
  for (const file of ['start.cmd','start.ps1','start.sh','start.mjs']) assert.ok(readdirSync(dir).includes(file));
  assert.match(execFileSync(process.execPath,[join(dir,'start.mjs'),'--help'],{encoding:'utf8'}),/restart/);
  for (const entry of readdirSync(dir,{recursive:true,withFileTypes:true})) {
    if (!entry.isSymbolicLink()) continue;
    const link=join(entry.parentPath,entry.name);
    assert.ok(!isAbsolute(readlinkSync(link)) && realpathSync(link).startsWith(realpathSync(dir)+sep),link);
  }
  const packages = readdirSync(join(dir,'bin/node_modules'),{recursive:true,withFileTypes:true});
  assert.ok(!packages.some(entry => basename(entry.parentPath)==='@napi-rs' && /^canvas(?:-|$)/.test(entry.name)),
    'Lite must not include the optional Canvas renderer or its native binaries');
  const {bridgePlugins}=await import(pathToFileURL(join(dir,'bin/plugin/bridge/catalog.js')));
  assert.ok(bridgePlugins.some(plugin=>plugin.id==='pi'));
  assert.ok(!readdirSync(join(dir,'bin/plugin/bridge/pi')).includes('worker'));
  // Reopen a real Lite installation after a disabled bridge was uninstalled.
  // Only the external worker is synthetic. No host credentials or login files.
  writeFileSync(join(dir,'config/bridges.local.json'),JSON.stringify({
    enabled:['pi'],roles:{},options:{retired:{model:'obsolete'}},
  }));
  const worker=join(dir,'offline.mjs');
  writeFileSync(worker,[
    "import {createInterface} from 'node:readline';",
    "for await(const line of createInterface({input:process.stdin})){",
    " const {id}=JSON.parse(line);",
    " const result={provider:'offline',model:'test',ready:true,reasoning:'none',images:false,search:false};",
    " console.log(JSON.stringify({id,result}));",
    "}",
  ].join('\n'));
  writeFileSync(join(dir,'reopen.mjs'),[
    "import assert from 'node:assert/strict';",
    "import {openBot} from './bin/admin/runtime/bot.js';",
    "const bot=await openBot({canRestart:()=>false,health(){},restart(){assert.fail();}});",
    "try {",
    " const state=bot.snapshot('compact');",
    " assert.equal(state.modelReady,true);",
    " assert.deepEqual(state.bridges.retainedOptions,['retired']);",
    " assert.deepEqual(state.bridges.settings.options,{});",
    "} finally {await bot.close();}",
  ].join('\n'));
  execFileSync(process.execPath,['reopen.mjs','--bridges'],{cwd:dir,timeout:20000,
    env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:dir,TMP:dir,
      HOME:dir,USERPROFILE:dir,POT_PI_BRIDGE:worker,PI_OFFLINE:'1'}});
  const {ContentRegistry}=await import(pathToFileURL(join(dir,'bin/harness/content/registry.js')));
  const registry=new ContentRegistry({ready:false});
  assert.deepEqual(registry.choices.image,['pi']);
  const {services}=await import(pathToFileURL(join(dir,'bin/harness/service-catalog.js')));
  const ids=new Set(services.map(plugin=>plugin.id));
  for (const id of ['chatgpt-image','chatgpt-search','deepseek-search','qwen3-tts','openai-compatible','searxng','comfyui','pi','mcp'])
    assert.ok(ids.has(id),id);
  const mcp=await import(pathToFileURL(join(dir,'bin/node_modules/@earendil-works/pi-mcp/dist/index.js')));
  assert.equal(typeof mcp.McpClient,'function');
  const {httpDispatcher}=await import(pathToFileURL(join(dir,'bin/plugin/providers/mcp/environment.js')));
  const dispatcher=await httpDispatcher('http://127.0.0.1/mcp');
  await dispatcher.destroy();
  const schema=await import(pathToFileURL(join(dir,'bin/node_modules/@earendil-works/pi-schema/dist/index.js')));
  assert.ok(schema.compile({type:'object'}).check({}));
  assert.equal(registry.config.providers.speech.plugin,'chatgpt-stt');
  assert.equal(registry.get('audio'),undefined);
  assert.equal(typeof registry.sender('audio'),'function');
  assert.equal(typeof registry.get('card'),'function');
  const extractDocument=registry.get('document');
  const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body><w:p><w:r><w:t>Pot lite</w:t></w:r></w:p></w:body></w:document>';
  for (const [format,bytes] of [['pdf',pdf('Pot lite')],['docx',zip([['word/document.xml',xml]])]]) {
    assert.match((await extractDocument(bytes,format,AbortSignal.timeout(10000))).text,/Pot lite/);
  }
} finally {
  rmSync(dir,{recursive:true,force:true});
}
