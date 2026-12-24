import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export async function localTls(t,handle) {
  const dir=mkdtempSync(join(tmpdir(),'pot-local-tls-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const key=join(dir,'key.pem'), cert=join(dir,'cert.pem');
  try {
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
      '-subj','/CN=api.bot.qq.com','-addext','subjectAltName=DNS:api.bot.qq.com,DNS:cdn.qpic.cn,DNS:docs.example.org',
      '-keyout',key,'-out',cert],{stdio:'ignore'});
  } catch(error) {
    if(error.code!=='ENOENT')throw error;
    t.skip('OpenSSL CLI unavailable');
    return;
  }
  const ca=readFileSync(cert);
  const server=https.createServer({key:readFileSync(key),cert:ca},handle);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return {server,ca};
}
