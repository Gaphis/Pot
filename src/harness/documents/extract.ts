import { Worker } from 'node:worker_threads';
import { inputBytes,type InputFormat } from '../../shared/documents.js';
import { redactCredentials } from '../../shared/sensitive-text.js';

let active=0;
const limit=128*1024;

function decodeText(bytes:Buffer) {
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw Error('Input is not text');
  return text;
}

// Parse binary documents away from the bot event loop. No filename, file
// descriptor, remote URL, login data or inherited Node flags reach the worker.
async function binaryText(bytes:Buffer,format:'pdf'|'docx',signal:AbortSignal,page?:number) {
  if (active>=2) throw Error('Parser busy');
  active++;
  let worker:Worker|undefined;
  try {
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(12000)]);
    const data=Uint8Array.from(bytes);
    const child=worker=new Worker(new URL('./parse-worker.js',import.meta.url),{
      workerData:{format,data,limit,page},transferList:[data.buffer],env:{},execArgv:[],
      resourceLimits:{maxOldGenerationSizeMb:160,maxYoungGenerationSizeMb:16,stackSizeMb:4},
      stdout:true,stderr:true,
    });
    child.stdout.resume();child.stderr.resume();
    return await new Promise<string>((resolve,reject)=>{
      const failed=()=>reject(Error('Document unavailable'));
      const abort=()=>reject(deadline.reason);
      child.once('message',result=>typeof result==='string' ? resolve(result) : failed());
      child.once('error',failed);
      child.once('exit',()=>{deadline.removeEventListener('abort',abort);failed();});
      deadline.addEventListener('abort',abort,{once:true});
      if (deadline.aborted) abort();
    });
  } finally {await worker?.terminate();active--;}
}

export async function extractDocumentText(bytes:Buffer,format:InputFormat,signal:AbortSignal,page?:number) {
  signal.throwIfAborted();
  if (!bytes.length || bytes.length>inputBytes) throw Error('Invalid size');
  const pdf=bytes.toString('ascii',0,5)==='%PDF-',zip=bytes.length>=4 && bytes.readUInt32LE(0)===0x04034b50;
  if ((format==='pdf')!==pdf || (format==='docx')!==zip) throw Error('Wrong document type');
  if (page!==undefined && (format!=='pdf' || !Number.isInteger(page) || page<1 || page>120))
    throw Error('Invalid page');
  const raw=format==='pdf'||format==='docx' ? await binaryText(bytes,format,signal,page) : decodeText(bytes);
  signal.throwIfAborted();
  if (format==='json') JSON.parse(raw);
  // The worker's extra character may itself be removed during cleanup.
  const clean=redactCredentials(raw).replace(/[\u202a-\u202e\u2066-\u2069]/gu,'').trim();
  return {text:clean.slice(0,limit),truncated:raw.length>limit || clean.length>limit};
}

export async function extractDocument(bytes:Buffer,format:InputFormat,signal:AbortSignal,page?:number) {
  return (await extractDocumentText(bytes,format,signal,page)).text;
}
