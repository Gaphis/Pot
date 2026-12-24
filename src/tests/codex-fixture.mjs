import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PiProvider } from '../../bin/harness/pi-provider.js';
import assert from 'node:assert/strict';

export async function offlineCodex(t,model='gpt-6-luna') {
  const dir=mkdtempSync(join(tmpdir(),'pot-codex-'));
  const save=(name,obj)=>writeFileSync(join(dir,name),JSON.stringify(obj),{mode:0o600});
  const account=Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'offline'}})).toString('base64');
  save('auth.json',{'openai-codex':{type:'oauth',access:'fixture.'+account+'.offline',refresh:'offline',expires:Date.now()+3600000}});
  save('settings.json',{defaultProvider:'openai-codex',defaultModel:model});
  const file=join(dir,'requests.jsonl');
  writeFileSync(file,'');
  const env={PI_CODING_AGENT_DIR:dir,PI_OFFLINE:'1',POT_PI_BRIDGE:fileURLToPath(new URL('../../bin/bridge/bridge.js',import.meta.url)),
    NODE_OPTIONS:'--import='+new URL('./offline-codex.mjs',import.meta.url).href};
  const old={...process.env};
  let provider;
  try {
    Object.assign(process.env,env);
    provider=new PiProvider('pi');
  } finally {
    for(const key of Object.keys(env)) {
      if(old[key]===undefined)delete process.env[key];
      else process.env[key]=old[key];
    }
  }
  t.after(async()=>{await provider.close();rmSync(dir,{recursive:true,force:true});});
  const selection=await provider.selection();
  assert.equal(selection.provider,'openai-codex');
  assert.ok(selection.ready);
  const requests=()=>readFileSync(file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
  return {provider,selection,requests};
}
