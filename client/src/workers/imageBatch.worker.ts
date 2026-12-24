import {initializeImageMagick} from '@imagemagick/magick-wasm';
import magickUrl from '@imagemagick/magick-wasm/magick.wasm?url';
import {assertBatchSize, planBatchImage, type BatchSettings} from '../../../shared/imageBatch.ts';
import {extractImagePalette, replaceImageColors, type ImagePalette} from '../../../shared/imageColorReplace.ts';
import {decodeTiff, encodeWebP} from '../utils/imageBatchCodecs.ts';
import {exportDownloadFileName} from '../utils/imageToolsExportName.ts';
import {downscaleForPreview} from '../utils/imageToolsList.ts';
import {defaultExportFormat, type PixelBuffer, type SourceKind} from '../utils/imageToolsTypes.ts';

export type ImageBatchRequest = {type: 'preview'; file: File} | {type: 'process'; file: File; settings: BatchSettings};
export type ImageBatchReply =
 | {type: 'preview'; preview: PixelBuffer; palette: ImagePalette}
 | {type: 'processed'; name: string; blob: Blob; width: number; height: number}
 | {type: 'error'; error: string};

let codecs: Promise<void> | undefined;
function loadCodecs() {
 // Pass bytes because the library's URL loader rejects the desktop app's custom scheme.
 return codecs ??= fetch(magickUrl).then(async response => {
  if (!response.ok) throw new Error('无法加载图片编解码组件');
  await initializeImageMagick(new Uint8Array(await response.arrayBuffer()));
 });
}

async function detectFormat(file: File): Promise<SourceKind> {
 const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
 const magic = String.fromCharCode(...header);
 if (magic.startsWith('\xff\xd8\xff')) return 'jpeg';
 if (magic.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
 if (magic.startsWith('GIF87a') || magic.startsWith('GIF89a')) return 'gif';
 if (magic.startsWith('RIFF') && magic.endsWith('WEBP')) return 'webp';
 if (/^(II[*+]\x00|MM\x00[*+])/.test(magic)) return 'tiff';
 throw new Error('文件损坏或图片格式不支持');
}

function canvas(width: number, height: number) {
 assertBatchSize(width, height);
 const context = new OffscreenCanvas(width, height).getContext('2d');
 if (!context) throw new Error('无法创建图片画布');
 return context;
}

async function decode(file: File, kind: SourceKind) {
 if (kind === 'tiff') {
  await loadCodecs();
  const {data, width, height} = decodeTiff(new Uint8Array(await file.arrayBuffer()));
  const source = canvas(width, height);
  source.putImageData(new ImageData(data, width, height), 0, 0);
  return source;
 }
 const bitmap = await createImageBitmap(file);
 try {
  const source = canvas(bitmap.width, bitmap.height);
  source.drawImage(bitmap, 0, 0);
  return source;
 } finally {
  bitmap.close();
 }
}

async function processImage(message: ImageBatchRequest): Promise<ImageBatchReply> {
 if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
  throw new Error('当前浏览器不支持后台图片处理，请使用新版浏览器');
 }
 const {file} = message;
 const kind = await detectFormat(file);
 const source = await decode(file, kind);
 const {width, height} = source.canvas;
 const readPixels = () => source.getImageData(0, 0, width, height);
 let output: OffscreenCanvasRenderingContext2D | undefined;
 try {
  if (message.type === 'preview') {
   // ImageData dimensions are prototype getters. Keep them on the plain
   // buffer even when a small preview skips downscaling.
   const pixels = {width, height, data:readPixels().data};
   return {type: 'preview', preview: downscaleForPreview(pixels, 256).buffer, palette: extractImagePalette(pixels)};
  }
  const {settings} = message;
  const {rect, layout} = planBatchImage(width, height, settings, readPixels);
  if (settings.operation === 'colorReplace') {
   const pixels = readPixels();
   pixels.data.set(replaceImageColors(pixels, settings.colorReplace).data);
   source.putImageData(pixels, 0, 0);
  }
  const format = settings.format === 'original' ? defaultExportFormat(kind) : settings.format;
  output = canvas(layout.width, layout.height);
  const background = settings.background ?? (format === 'jpeg' ? settings.jpegMatte : null);
  if (background) {
   output.fillStyle = background;
   output.fillRect(0, 0, layout.width, layout.height);
  }
  output.imageSmoothingQuality = 'high';
  output.drawImage(source.canvas, rect.x, rect.y, rect.width, rect.height,
   layout.x, layout.y, layout.imageWidth, layout.imageHeight);
  const type = 'image/' + format;
  let blob = await output.canvas.convertToBlob({type, quality: settings.quality / 100});
  // A browser without a WebP encoder may silently return a PNG.
  if (format === 'webp' && blob.type !== type) {
   await loadCodecs();
   blob = encodeWebP(output.getImageData(0, 0, layout.width, layout.height), settings.quality);
  }
  if (blob.type !== type || !blob.size) throw new Error('图片编码失败');
  return {type: 'processed', name: exportDownloadFileName(file.name, format), blob, width: layout.width, height: layout.height};
 } finally {
  source.canvas.width = 0;
  if (output) output.canvas.width = 0;
 }
}

self.onmessage = async ({data}: MessageEvent<ImageBatchRequest>) => {
 try {
  self.postMessage(await processImage(data));
 } catch (error) {
  self.postMessage({type: 'error', error: error instanceof Error ? error.message : '无法处理该图片'});
 }
};
