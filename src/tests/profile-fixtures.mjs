import { after } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../../bin/harness/contracts.js';

const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url),'utf8'));
export const profileConfig=()=>configSchema.parse({...defaults,persona:'测试',directWindowMs:0});

// Individual t.after hooks close SQLite first. Windows refuses to remove
// open database files, so delete the isolated directories after the suite.
const root=mkdtempSync(join(tmpdir(),'pot-profile-tests-'));
after(()=>rmSync(root,{recursive:true,force:true}));
export const profileDir=()=>mkdtempSync(join(root,'case-'));
