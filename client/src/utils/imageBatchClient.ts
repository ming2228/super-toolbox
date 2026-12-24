import type {BatchSettings, ImageBatchJob} from '../../../shared/imageBatch.ts';
import type {ImageBatchRequest, ImageBatchReply} from '../workers/imageBatch.worker.ts';
import type {BatchOutput} from './batchOutput.ts';
import {randomId} from './randomId.ts';

export type ClientImageJob = ImageBatchJob & {exportResult?: 'browser' | 'saved' | 'empty' | 'failed'};
type Output = Pick<BatchOutput, 'add' | 'fail' | 'finish' | 'abort'>;

async function withWorker<T>(signal: AbortSignal, task: (worker: Worker) => Promise<T>) {
 signal.throwIfAborted();
 const worker = new Worker(new URL('../workers/imageBatch.worker.ts', import.meta.url), {type: 'module'});
 try {
  return await task(worker);
 } finally {
  worker.terminate();
 }
}

// One request at a time bounds memory and allows cancellation during a synchronous pixel operation.
async function request(worker: Worker, signal: AbortSignal, message: ImageBatchRequest) {
 signal.throwIfAborted();
 let cancel: () => void;
 const result = new Promise<ImageBatchReply>((resolve, reject) => {
  cancel = () => reject(signal.reason);
  signal.addEventListener('abort', cancel, {once: true});
  worker.onmessage = ({data}) => resolve(data);
  worker.onerror = worker.onmessageerror = () => reject(new Error('图片处理线程运行失败'));
  worker.postMessage(message);
 });
 try {
  return await result;
 } finally {
  signal.removeEventListener('abort', cancel!);
  worker.onmessage = worker.onerror = worker.onmessageerror = null;
 }
}

export async function readClientColorReference(file: File, signal: AbortSignal) {
 const result = await withWorker(signal, worker => request(worker, signal, {type: 'preview', file}));
 if (result.type !== 'preview') throw new Error(result.type === 'error' ? result.error : '参考图读取失败');
 return result;
}

export async function runClientImageBatch(
 files: {id: string; file: File}[], settings: BatchSettings, signal: AbortSignal,
 output: Output, update: (job: ClientImageJob) => void
) {
 const job: ClientImageJob = {
  id: randomId(), status: 'running', createdAt: Date.now(), outputDirectory: '', cancelRequested: false,
  files: files.map(({id, file}) => ({id, name: file.name, status: 'pending'})),
  processed: 0, total: files.length, succeeded: 0, failed: 0
 };
 const publish = () => update({...job, files: [...job.files]});
 try {
  await withWorker(signal, async worker => {
   let nextUpdate = 0;
   for (const [index, {file}] of files.entries()) {
    job.files[index] = {...job.files[index], status: 'running'};
    if (Date.now() >= nextUpdate) {
     publish();
     nextUpdate = Date.now() + 100;
    }
    const result = await request(worker, signal, {type: 'process', file, settings});
    signal.throwIfAborted();
    if (result.type === 'error') {
     job.failed++;
     output.fail(file.name, result.error);
     job.files[index] = {...job.files[index], status: 'failed', error: result.error};
    } else if (result.type === 'processed') {
     const outputName = await output.add(result.name, result.blob);
     job.succeeded++;
     job.files[index] = {...job.files[index], status: 'completed', outputName, width: result.width, height: result.height};
    } else throw new Error('图片处理结果无效');
    job.processed++;
   }
  });
  publish();
  signal.throwIfAborted();
  job.exportResult = await output.finish();
  job.status = 'completed';
 } catch (error) {
  job.cancelRequested = true;
  job.status = 'cancelled';
  if (!signal.aborted) job.exportResult = 'failed';
  await output.abort();
  throw error;
 } finally {
  publish();
 }
}
