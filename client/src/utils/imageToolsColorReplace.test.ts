import assert from 'node:assert/strict';
import {test} from 'node:test';
import {extractImagePalette, replaceImageColors, validateColorReplaceSettings} from '../../../shared/imageColorReplace.ts';
import {applyImageOps} from './imageToolsPipeline.ts';
import {createDefaultImageOps} from './imageToolsTypes.ts';
import {createImageComputeScheduler} from './imageToolsCompute.ts';
import {prepareColorReplacementPreview} from './imageToolsColorPreview.ts';

const pixels = (data: number[]) => ({data: new Uint8ClampedArray(data), width: data.length / 4, height: 1});

test('replaces RGB while preserving alpha, transparent hidden pixels and input data', () => {
 const input = pixels([0,0,0,255, 0,0,0,100, 7,8,9,0, 255,255,255,255]);
 const before = [...input.data];
 const result = replaceImageColors(input, {tolerance:0,rules:[{from:'#000000',to:'#ff0000'}]});
 assert.deepEqual([...result.data], [255,0,0,255, 255,0,0,100, 7,8,9,0, 255,255,255,255]);
 assert.deepEqual([...input.data], before);
});

test('applies multiple mappings simultaneously so swapping two colors does not cascade', () => {
 const result = replaceImageColors(pixels([255,0,0,255, 0,0,255,255, 0,255,0,255]), {tolerance:0,rules:[
  {from:'#ff0000',to:'#0000ff'},{from:'#0000ff',to:'#ff0000'},{from:'#00ff00',to:'#ff00ff'}
 ]});
 assert.deepEqual([...result.data], [0,0,255,255, 255,0,0,255, 255,0,255,255]);
});

test('uses tolerance for near colors, choosing the nearest mapping and retaining unmatched pixels', () => {
 const input = pixels([10,10,10,128, 21,21,21,255, 100,200,40,255]);
 const result = replaceImageColors(input, {tolerance:5,rules:[{from:'#000000',to:'#ff0000'},{from:'#181818',to:'#0000ff'}]});
 assert.deepEqual([...result.data], [255,0,0,128, 0,0,255,255, 100,200,40,255]);
 const strict = replaceImageColors(input, {tolerance:0,rules:[{from:'#000000',to:'#ff0000'}]});
 assert.deepEqual([...strict.data], [...input.data]);
});

test('detects mono/duo/tricolor palettes without counting alpha shades or hidden transparent RGB', () => {
 const palette = extractImagePalette(pixels([0,0,0,255, 0,0,0,128, 255,0,0,255, 0,0,255,255, 255,255,255,0]));
 assert.deepEqual(palette.colors.map(entry => entry.color), ['#000000','#0000ff','#ff0000']);
 assert.equal(palette.truncated, false);
 assert.deepEqual(extractImagePalette(pixels([1,2,3,0])).colors, []);
 const many = extractImagePalette(pixels(Array.from({length:30}, (_, index) => [index * 5,0,0,255]).flat()));
 assert.equal(many.colors.length, 24); assert.equal(many.truncated, true);
});

test('validates rules and tolerance and normalizes hex case', () => {
 assert.deepEqual(validateColorReplaceSettings(undefined), {tolerance:0,rules:[]});
 assert.deepEqual(validateColorReplaceSettings({rules:[{from:'#FF0000',to:'#aAbBcC'}]}).rules, [{from:'#ff0000',to:'#aabbcc'}]);
 for (const invalid of [{tolerance:-1},{tolerance:101},{tolerance:'10'},{tolerance:null},{rules:'bad'},{rules:[{from:'red',to:'#ffffff'}]},{rules:[{from:'#ffffff',to:'#ffffffff'}]},{rules:[{from:'#ffffff',to:'#000000'},{from:'#FFFFFF',to:'#ff0000'}]}]) {
  assert.throws(() => validateColorReplaceSettings(invalid));
 }
});

test('pipeline replaces displayed colors after brightness and preserves geometry', () => {
 const ops = createDefaultImageOps('png');
 ops.brightness = 100;
 ops.colorReplace = {tolerance:0,rules:[{from:'#ffffff',to:'#0000ff'}]};
 const result = applyImageOps(pixels([0,0,0,100]), ops);
 assert.deepEqual([...result.data], [0,0,255,100]);
 assert.equal(result.width, 1); assert.equal(result.height, 1);
});

test('uses the worker for color replacement so older WASM cannot silently ignore it', async () => {
 const ops = createDefaultImageOps('png');
 ops.colorReplace = {tolerance:0,rules:[{from:'#000000',to:'#ff0000'}]};
 const scheduler = createImageComputeScheduler({
  wasmApply: source => source,
  workerApply: (source, value) => applyImageOps(source, value)
 });
 assert.deepEqual([...(await scheduler.apply(pixels([0,0,0,255]), ops)).data], [255,0,0,255]);
});

test('color previews retain one-pixel crops and detect colors before preview reduction', async () => {
 const input={width:2000,height:1,data:new Uint8ClampedArray(2000*4)};
 input.data.set([23,64,178,128],1000*4);
 const ops=createDefaultImageOps('png'); ops.crop={x:1000,y:0,width:1,height:1};
 const result=await prepareColorReplacementPreview(input,ops,applyImageOps);
 assert.deepEqual([result.preview.width,result.preview.height],[1,1]);
 assert.deepEqual(result.palette.colors.map(entry=>entry.color),['#1740b2']);
});
