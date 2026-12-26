import { qqImageLimit } from '../../shared/media.js';

// Only used after QQ explicitly rejects an image at /files. Keep the
// original cache entry, its digest and its use counters untouched.
export async function compatibleImage(bytes: Buffer, signal: AbortSignal) {
  const { default: sharp } = await import('sharp');
  signal.throwIfAborted();
  const limitInputPixels = 16_777_216;
  const options = { limitInputPixels, failOn: 'error' as const };
  const meta = await sharp(bytes, options).metadata();
  signal.throwIfAborted();
  const pages = meta.pages ?? 1;
  if (!meta.width || !meta.height || pages > 160 || meta.width * meta.height * pages > limitInputPixels) return;
  if (pages > 1) {
    const animation = await sharp(bytes, {...options, animated:true}).timeout({seconds:5})
      .gif({effort:2}).toBuffer();
    if (animation.length < qqImageLimit && !animation.equals(bytes)) return animation;
    signal.throwIfAborted();
  }
  const still = await sharp(bytes, {...options, pages:1}).timeout({seconds:5})
    .autoOrient().resize({width:1024, height:1024, fit:'inside', withoutEnlargement:true})
    .toColourspace('srgb').png({compressionLevel:9}).toBuffer();
  if (still.length < qqImageLimit && !still.equals(bytes)) return still;
}
