import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test, type TestContext} from 'node:test';
import {initializeImageMagick} from '@imagemagick/magick-wasm';
import sharp from 'sharp';
import {createBatchSettings} from '../../../shared/imageBatch.ts';
import type {ImageBatchReply, ImageBatchRequest} from '../workers/imageBatch.worker.ts';
import {runClientImageBatch, readClientColorReference, type ClientImageJob} from './imageBatchClient.ts';
import {decodeTiff, encodeWebP} from './imageBatchCodecs.ts';

test('bundled WASM reads TIFF RGBA and provides a WebP encoder', async () => {
 await initializeImageMagick(await readFile(new URL(import.meta.resolve('@imagemagick/magick-wasm/magick.wasm'))));
 const tiff = await sharp({create:{width:3, height:2, channels:4, background:'#ff000080'}}).tiff({compression:'lzw'}).toBuffer();
 const pixels = decodeTiff(tiff);
 assert.deepEqual([pixels.width, pixels.height], [3, 2]);
 assert.deepEqual(Array.from(pixels.data.slice(0, 4)), [255, 0, 0, 128]);
 const webp = encodeWebP(pixels, 90);
 assert.equal(webp.type, 'image/webp');
 const result = await sharp(await webp.arrayBuffer()).metadata();
 assert.deepEqual([result.format, result.width, result.height, result.hasAlpha], ['webp', 3, 2, true]);
});

const files = ['bad.png', 'good.png'].map((name, i) => ({id:String(i), file:new File(['x'], name)}));

function mockWorker(t: TestContext, respond: (request: ImageBatchRequest) => ImageBatchReply | void) {
 const previous = globalThis.Worker;
 const stats = {sent:0, terminated:0};
 class ImageWorker {
  onmessage?: (event:{data:ImageBatchReply}) => void;
  terminate() {stats.terminated++;}
  postMessage(message: ImageBatchRequest) {
   stats.sent++;
   const data = respond(message);
   if (data) queueMicrotask(() => this.onmessage?.({data}));
  }
 }
 Object.defineProperty(globalThis, 'Worker', {value:ImageWorker, configurable:true});
 t.after(() => Object.defineProperty(globalThis, 'Worker', {value:previous, configurable:true}));
 return stats;
}

function fakeOutput() {
 return {
  failed: [] as string[], names: [] as string[], aborted: false, done:false,
  fail(name:string, reason:string) {this.failed.push(name + ' ' + reason);},
  async add(name:string) {this.names.push(name);return 'renamed.png';},
  async finish() {this.done = true;return 'browser' as const;},
  async abort() {this.aborted = true;}
 };
}

test('serial processing continues on a bad image, reports final names and frees the worker', async t => {
 const stats = mockWorker(t, ({file}) => file.name === 'bad.png' ? {type:'error', error:'无法解码'}
  : {type:'processed', blob:new Blob(['out']), name:file.name, width:5, height:4});
 const output = fakeOutput(), events: ClientImageJob[] = [];
 await runClientImageBatch(files, createBatchSettings(), new AbortController().signal, output, job => events.push(job));
 const last = events.at(-1)!;
 assert.deepEqual([last.status, last.processed, last.failed, last.succeeded, last.exportResult], ['completed', 2, 1, 1, 'browser']);
 assert.equal(events[0].files[0].status, 'running');
 assert.equal(last.files[1].outputName, 'renamed.png');
 assert.deepEqual(output.failed, ['bad.png 无法解码']);
 assert.deepEqual(output.names, ['good.png']);
 assert.deepEqual(stats, {sent:2, terminated:1});
});

test('cancellation discards pending ZIP and stops the in-flight worker', async t => {
 const controller = new AbortController(), output = fakeOutput(), events: ClientImageJob[] = [];
 const stats = mockWorker(t, () => {});
 const result = runClientImageBatch(files, createBatchSettings(), controller.signal, output, job => events.push(job));
 controller.abort();
 await assert.rejects(result, {name:'AbortError'});
 assert.equal(events.at(-1)?.status, 'cancelled');
 assert.deepEqual([output.aborted, output.done], [true, false]);
 assert.deepEqual(stats, {sent:1, terminated:1});
});

test('client color preview is cancellable independently', async t => {
 const controller = new AbortController();
 const stats = mockWorker(t, request => {assert.equal(request.type, 'preview');});
 const result = readClientColorReference(files[0].file, controller.signal);
 controller.abort();
 await assert.rejects(result, {name:'AbortError'});
 assert.equal(stats.terminated, 1);
});

test('output failures abort pending files and never announce a completed download', async t => {
 const stats = mockWorker(t, ({file}) => ({type:'processed', blob:new Blob(['out']), name:file.name, width:1, height:1}));
 const output = fakeOutput(), events: ClientImageJob[] = [];
 output.add = async () => {throw new Error('batch limit');};
 await assert.rejects(runClientImageBatch(files, createBatchSettings(), new AbortController().signal, output, job => events.push(job)), /batch limit/);
 assert.equal(events.at(-1)?.exportResult, 'failed');
 assert.deepEqual([output.aborted, output.done], [true, false]);
 assert.deepEqual(stats, {sent:1, terminated:1});
});
