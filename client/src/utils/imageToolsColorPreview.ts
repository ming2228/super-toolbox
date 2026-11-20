import {createColorReplaceSettings, extractImagePalette} from '../../../shared/imageColorReplace.ts';
import type {ApplyImageOpsFn} from './imageToolsCompute.ts';
import type {ImageOps, PixelBuffer} from './imageToolsTypes.ts';
import {downscaleForPreview} from './imageToolsList.ts';

/** Apply geometry before reducing the preview so a valid tiny crop cannot disappear. */
export async function prepareColorReplacementPreview(source: PixelBuffer, ops: ImageOps, apply: ApplyImageOpsFn) {
 const pixels = await apply(source, {...ops, colorReplace: createColorReplaceSettings()});
 return {preview: downscaleForPreview(pixels, 1000).buffer, palette: extractImagePalette(pixels)};
}
