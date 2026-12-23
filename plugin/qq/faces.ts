// QQ sends named faces and unnamed stickers using the same wrapper. The latter
// can have faceId="0" and an empty JSON text even when a real image is attached.
function faceText(id: string, ext: string, image: boolean) {
  if (ext && ext.length <= 8192 && /^[A-Za-z0-9+/_=-]+$/.test(ext)) {
    try {
      const data = JSON.parse(Buffer.from(ext, 'base64').toString('utf8'));
      if (typeof data?.text === 'string') {
        const name = data.text.trim().replace(/^\[(.*)\]$/u, '$1').trim();
        if (name && name.length <= 48 && !/[<>\[\]\p{C}\uFFFD]|:\/\//u.test(name)) return '〔表情：' + name + '〕';
      }
    } catch { /* Missing and malformed metadata still get a readable marker. */ }
  }
  if (image) return '〔表情包〕';
  return /^\d{1,8}$/.test(id) && id !== '0' ? '〔QQ表情 #' + id + '〕' : '〔QQ表情〕';
}

export function normalizeFaces(text: string, hasImage: boolean) {
  return text.replace(/\[<face,id=(\d{1,8})\/?>\]|<faceType\s*=\s*\d+[^<>\r\n]*>/gi,
    (tag: string, oldId?: string) => {
      if (oldId) return '〔QQ表情 #' + oldId + '〕';
      const id = /,\s*faceId\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? '';
      const ext = /,\s*ext\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? '';
      return faceText(id,ext,hasImage);
    });
}
