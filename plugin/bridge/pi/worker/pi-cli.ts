import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { piEnvironment } from '../network.js';

// Resolve the pinned CLI's Node entry directly. No shell or npm shim gets
// to reinterpret user arguments or the environment of the login process.
export function runPiCli(args:string[]) {
  const dir=fileURLToPath(new URL('../../../../node_modules/@earendil-works/pi-coding-agent/',import.meta.url));
  const {bin}=JSON.parse(readFileSync(resolve(dir,'package.json'),'utf8'));
  const result=spawnSync(process.execPath,[resolve(dir,bin.pi),...args],{
    env:piEnvironment(process.env),stdio:'inherit',
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
