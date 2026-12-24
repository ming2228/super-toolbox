import {
 ColorSpace, ImageMagick, MagickFormat, MagickImageInfo, MagickReadSettings
} from '@imagemagick/magick-wasm';
import {assertBatchSize} from '../../../shared/imageBatch.ts';
import type {PixelBuffer} from './imageToolsTypes.ts';

// The caller loads the bundled WASM module only for unsupported native codecs.
export function decodeTiff(bytes: Uint8Array) {
 const settings = new MagickReadSettings({format: MagickFormat.Tiff, frameIndex: 0, frameCount: 1});
 const info = MagickImageInfo.create(bytes, settings);
 assertBatchSize(info.width, info.height);
 return ImageMagick.read(bytes, settings, image => {
  image.autoOrient();
  image.colorSpace = ColorSpace.sRGB;
  const {width, height} = image;
  const pixels = image.getPixels(p => p.toByteArray(0, 0, width, height, 'RGBA'));
  if (!pixels) throw new Error('无法读取 TIFF 像素');
  return {width, height, data: new Uint8ClampedArray(pixels)};
 });
}

export function encodeWebP({width, height, data}: PixelBuffer, quality: number) {
 const settings = new MagickReadSettings({format: MagickFormat.Rgba, width, height, depth: 8});
 return ImageMagick.read(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), settings, image => {
  image.quality = quality;
  return image.write(MagickFormat.WebP, bytes => new Blob([new Uint8Array(bytes)], {type: 'image/webp'}));
 });
}
