import { parentPort, workerData } from 'node:worker_threads';
import { fromBufferPromise } from 'yauzl';
import { SaxesParser } from 'saxes';

const {format,data,limit,page:requested}=workerData as {format:'pdf'|'docx';data:Uint8Array;limit:number;page?:number};

async function pdf() {
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs');
  const job=getDocument({data,disableFontFace:true,useSystemFonts:false,useWorkerFetch:false,
    isOffscreenCanvasSupported:false,enableXfa:false,stopAtErrors:true,verbosity:0});
  try {
    const doc=await job.promise;
    if (doc.numPages>120 || (requested && requested>doc.numPages)) throw Error('Invalid page count');
    let text='';
    for(let n=requested??1;n<=(requested??doc.numPages) && text.length<=limit;n++) {
      const page=await doc.getPage(n);
      const content=await page.getTextContent();
      const lines=content.items.flatMap(item=>'str' in item ? [item.str+(item.hasEOL?'\n':' ')] : []).join('').trim();
      if (lines) text+='〔第'+n+'页〕\n'+lines+'\n';
      page.cleanup();
    }
    return text.slice(0,limit+1);
  } finally {await job.destroy();}
}

async function docx() {
  const zip=await fromBufferPromise(Buffer.from(data),{lazyEntries:true,autoClose:false,strictFileNames:true});
  try {
    if (zip.entryCount>512) throw Error('Too many entries');
    let xml:Buffer|undefined;
    for await (const entry of zip.eachEntry()) {
      if (entry.isEncrypted() || /vbaProject\.bin$/i.test(entry.fileName)) throw Error('Unsupported archive');
      if (entry.fileName!=='word/document.xml') continue;
      const max=2*1024*1024;
      if (xml || entry.uncompressedSize>max) throw Error('Invalid document');
      const stream=await zip.openReadStreamPromise(entry);
      const chunks:Buffer[]=[];
      let size=0;
      for await (const chunk of stream) {
        if ((size+=chunk.length)>max) throw Error('Content too large');
        chunks.push(chunk);
      }
      xml=Buffer.concat(chunks);
    }
    if (!xml) throw Error('Missing document');
    // Only the Word body text is considered. No relationships, field
    // instructions, embedded objects, linked media, or external entities.
    const parser=new SaxesParser({xmlns:true});
    let text='',inText=false,inBody=false,deleted=0;
    const word=(uri:string)=>uri==='http://schemas.openxmlformats.org/wordprocessingml/2006/main' ||
      uri==='http://purl.oclc.org/ooxml/wordprocessingml/main';
    parser.on('doctype',()=>{throw Error('DTD forbidden');});
    parser.on('opentag',tag=>{
      if (!word(tag.uri)) return;
      if (tag.local==='body') inBody=true;
      if (tag.local==='del') deleted++;
      if (!inBody || deleted) return;
      if (tag.local==='t') inText=true;
      if (tag.local==='br') text+='\n';
      if (tag.local==='tab') text+='\t';
    });
    parser.on('text',s=>{if(inText && text.length<=limit)text+=s;});
    parser.on('closetag',tag=>{
      if (!word(tag.uri)) return;
      if (tag.local==='t') inText=false;
      if (tag.local==='p' && inBody && !deleted) text+='\n';
      if (tag.local==='body') inBody=false;
      if (tag.local==='del') deleted--;
    });
    parser.write(new TextDecoder('utf-8',{fatal:true}).decode(xml)).close();
    return text.slice(0,limit+1);
  } finally {zip.close();}
}

try {parentPort!.postMessage(await (format==='pdf'?pdf():docx()));}
catch {parentPort!.postMessage(null);}
