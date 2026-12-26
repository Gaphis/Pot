import type { Readable, Writable } from 'node:stream';

const idPrefixBytes=2048;

export type BoundedJsonLine =
  | {oversized:false; line:string}
  | {oversized:true; prefix:string};

// Keep at most one bounded line in memory. Once a frame exceeds the limit,
// retain only enough of its prefix to recover a leading request ID and discard
// bytes until the next newline.
export async function* boundedJsonLines(input:Readable,limit:number):AsyncGenerator<BoundedJsonLine> {
  if(!Number.isSafeInteger(limit)||limit<1)throw new RangeError('Invalid JSONL limit.');
  let buffer=Buffer.allocUnsafe(Math.min(4096,limit+1));
  let bytes=0;
  let prefix:Buffer|undefined;
  let oversized=false;
  let started=false;
  const reset=()=>{bytes=0;prefix=undefined;oversized=false;started=false;};
  const grow=(needed:number)=>{
    if(buffer.length>=needed)return;
    const next=Buffer.allocUnsafe(Math.min(limit+1,Math.max(needed,buffer.length*2)));
    buffer.copy(next,0,0,bytes);
    buffer=next;
  };
  const append=(data:Buffer)=>{
    if(!data.length)return;
    started=true;
    if(oversized)return;
    // One extra byte permits a terminal CR without accepting an oversized
    // LF-only frame.
    if(bytes+data.length<=limit+1){
      grow(bytes+data.length);
      data.copy(buffer,bytes);
      bytes+=data.length;
      return;
    }
    // Only oversized frames need a separately retained prefix. This also
    // avoids an unbounded array of tiny chunk references.
    const length=Math.min(idPrefixBytes,bytes+data.length);
    prefix=Buffer.allocUnsafe(length);
    const prior=Math.min(bytes,length);
    buffer.copy(prefix,0,0,prior);
    if(prior<length)data.copy(prefix,prior,0,length-prior);
    oversized=true;
    bytes=0;
  };
  const finish=():BoundedJsonLine=>{
    if(oversized)return {oversized:true,prefix:prefix!.toString('utf8')};
    let line=buffer.subarray(0,bytes);
    if(line.at(-1)===13)line=line.subarray(0,-1);
    return line.length>limit ? {oversized:true,prefix:line.subarray(0,idPrefixBytes).toString('utf8')} :
      {oversized:false,line:line.toString('utf8')};
  };
  for await(const raw of input){
    const chunk=Buffer.isBuffer(raw)?raw:Buffer.from(raw);
    let from=0;
    for(;;){
      const newline=chunk.indexOf(10,from);
      if(newline<0){append(chunk.subarray(from));break;}
      append(chunk.subarray(from,newline));
      // A newline also terminates an empty frame.
      if(!started)started=true;
      yield finish();
      reset();
      from=newline+1;
    }
  }
  if(started)yield finish();
}

// Managed requests and responses put ID first. Decode the JSON string token
// rather than accepting only ASCII IDs, while keeping the oversized body
// unparsed.
export function leadingJsonId(prefix:string) {
  const token=/^\s*\{\s*"id"\s*:\s*("(?:\\.|[^"\\])*")\s*[,}]/u.exec(prefix)?.[1];
  if(!token)return;
  try {
    const id=JSON.parse(token);
    if(typeof id==='string'&&id.length>=1&&id.length<=128)return id;
  } catch { /* An incomplete escape cannot identify a request. */ }
}

// Serialize writes so concurrent bridge calls cannot grow the stream buffer
// without bound. The write callback observes stream backpressure and errors.
export class BoundedJsonlWriter {
  private tail=Promise.resolve();
  constructor(private readonly output:Writable,private readonly limit:number){
    if(!Number.isSafeInteger(limit)||limit<1)throw new RangeError('Invalid JSONL limit.');
  }

  write(value:unknown){
    let line:string|undefined;
    try{line=JSON.stringify(value);}catch{return Promise.resolve(false);}
    if(line===undefined)return Promise.resolve(false);
    return this.writeLine(line);
  }

  writeLine(line:string){
    if(Buffer.byteLength(line)>this.limit)return Promise.resolve(false);
    const write=this.tail.then(()=>new Promise<void>((resolve,reject)=>{
      try{this.output.write(line+'\n',error=>error?reject(error):resolve());}
      catch(error){reject(error);}
    }));
    this.tail=write.catch(()=>{});
    return write.then(()=>true);
  }

  idle(){return this.tail;}
}
