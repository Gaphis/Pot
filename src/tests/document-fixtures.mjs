import { crc32, deflateRawSync } from 'node:zlib';

export function pdf(text) {
  const body='BT /F1 14 Tf 30 70 Td ('+text+') Tj ET';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length '+body.length+' >>\nstream\n'+body+'\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let data='%PDF-1.4\n';
  const offsets=[];
  for(const [i,object] of objects.entries()) {
    offsets.push(String(data.length).padStart(10,'0')+' 00000 n ');
    data+=(i+1)+' 0 obj\n'+object+'\nendobj\n';
  }
  const at=data.length;
  return Buffer.from(data+'xref\n0 6\n0000000000 65535 f \n'+offsets.join('\n')+'\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+at+'\n%%EOF\n');
}

export function zip(entries) {
  const files=[],central=[];
  let size=0;
  for (const [name,body] of entries) {
    const raw=Buffer.from(body),data=deflateRawSync(raw),key=Buffer.from(name);
    const local=Buffer.alloc(30),index=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(8,8);
    local.writeUInt32LE(crc32(raw),14);local.writeUInt32LE(data.length,18);
    local.writeUInt32LE(raw.length,22);local.writeUInt16LE(key.length,26);
    index.writeUInt32LE(0x02014b50);index.writeUInt16LE(20,4);local.copy(index,6,4,30);
    index.writeUInt32LE(size,42);
    files.push(local,key,data);central.push(index,key);
    size+=local.length+key.length+data.length;
  }
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(Buffer.concat(central).length,12);end.writeUInt32LE(size,16);
  return Buffer.concat([...files,...central,end]);
}
