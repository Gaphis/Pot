// PCM fixture with a long silent lead, to exercise real framing and trimming.
export function fixture(){
  const b=Buffer.alloc(44+48000);
  b.write('RIFF'); b.writeUInt32LE(b.length-8,4); b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16); b.writeUInt16LE(1,20); b.writeUInt16LE(1,22);
  b.writeUInt32LE(24000,24); b.writeUInt32LE(48000,28);
  b.writeUInt16LE(2,32); b.writeUInt16LE(16,34);
  b.write('data',36); b.writeUInt32LE(b.length-44,40);
  b.fill(1,44+24000);
  return b;
}
