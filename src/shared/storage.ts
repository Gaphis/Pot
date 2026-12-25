import { createHash, randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';

export const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export const sourceKey=(group:string,id:string)=>hash(JSON.stringify([group,id]));
export function atomicText(file:string,text:string) {
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(tmp,text,{flag:'wx',mode:0o600});
    renameSync(tmp,file);
  } finally { rmSync(tmp,{force:true}); }
}
