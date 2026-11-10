import fs from 'node:fs/promises';
import {constants, createWriteStream} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Readable, Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {DEFAULT_DOWNLOAD_CONCURRENCY, extractDownloadUrls, type DownloadFile, type DownloadJob} from '../../../shared/batchDownload.js';

type InternalJob = {view: DownloadJob; controllers: Set<AbortController>; touchedAt: number};
const terminal = (job: DownloadJob) => job.status === 'completed' || job.status === 'cancelled';
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function outputName(response: Response, url: string): string {
 const disposition = response.headers.get('content-disposition') ?? '';
 const encoded = disposition.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i)?.[1];
 const plain = disposition.match(/filename\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/i);
 let name = encoded ?? plain?.[1] ?? plain?.[2] ?? new URL(url).pathname.split('/').pop() ?? '';
 try {name = decodeURIComponent(name.trim());} catch { /* Preserve invalid percent sequences. */ }
 name = path.posix.basename(name.replaceAll('\\', '/')).replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/, '');
 if (!name || name === '.' || name === '..') name = 'download';
 if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
 // Leave room for collision suffixes within filesystem UTF-8 filename limits.
 const extension = path.extname(name).slice(0, 20);
 let stem = name.slice(0, name.length - path.extname(name).length);
 while (Buffer.byteLength(stem + extension) > 220) stem = Array.from(stem).slice(0, -1).join('');
 return (stem || 'download') + extension;
}

export class BatchDownloadManager {
 private jobs = new Map<string, InternalJob>();
 private queue: string[] = [];
 private pumping = false;
 private timeoutMs: number;
 constructor(options: {timeoutMs?: number} = {}) {this.timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;}

 async create(input: unknown, outputDirectory: unknown, concurrency: unknown = DEFAULT_DOWNLOAD_CONCURRENCY): Promise<DownloadJob> {
  if (typeof concurrency !== 'number' || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) throw new Error('并发数量必须是 1～10 的整数');
  if (typeof input !== 'string' || Buffer.byteLength(input) > 2 * 1024 * 1024) throw new Error('请输入不超过 2 MiB 的链接或 JSON 文本');
  const urls = extractDownloadUrls(input);
  if (!urls.length) throw new Error('未找到有效的 HTTP / HTTPS 链接');
  if (urls.length > 5000) throw new Error('每批最多下载 5000 个链接');
  if (typeof outputDirectory !== 'string' || !path.isAbsolute(outputDirectory.trim())) throw new Error('请选择输出目录的绝对路径');
  const directory = await fs.realpath(outputDirectory.trim());
  if (!(await fs.stat(directory)).isDirectory()) throw new Error('输出路径不是目录');
  await fs.access(directory, constants.W_OK);
  for (const [id, job] of this.jobs) if (terminal(job.view) && Date.now() - job.touchedAt > 3600000) this.jobs.delete(id);
  if (this.jobs.size >= 20) for (const [id, job] of this.jobs) {
   if (terminal(job.view)) this.jobs.delete(id);
   if (this.jobs.size < 20) break;
  }
  if (this.jobs.size >= 20) throw new Error('进行中的任务数量已达上限，请稍后再试');
  const id = randomUUID();
  const view: DownloadJob = {id, status: 'queued', outputDirectory: directory, concurrency, files: urls.map(url => ({id: randomUUID(), url, status: 'pending', bytes: 0})), logs: [], total: urls.length, processed: 0, succeeded: 0, failed: 0, cancelRequested: false};
  const job: InternalJob = {view, controllers: new Set(), touchedAt: Date.now()};
  this.log(job, 'info', '已提取 ' + urls.length + ' 个链接，并发数量 ' + concurrency + '，保存到 ' + directory);
  this.jobs.set(id, job); this.queue.push(id); void this.pump();
  return this.get(id);
 }

 private require(id: string): InternalJob {
  const job = this.jobs.get(id);
  if (!job) throw Object.assign(new Error('下载任务不存在或已过期'), {statusCode: 404});
  return job;
 }
 get(id: string): DownloadJob {
  const {view} = this.require(id);
  const succeeded = view.files.filter(file => file.status === 'completed').length;
  const failed = view.files.filter(file => file.status === 'failed').length;
  return {...view, files: view.files.map(file => ({...file})), logs: view.logs.map(log => ({...log})), succeeded, failed, processed: succeeded + failed};
 }
 cancel(id: string): DownloadJob {
  const job = this.require(id);
  if (!terminal(job.view) && !job.view.cancelRequested) {
   job.view.cancelRequested = true;
   this.log(job, 'info', '正在取消下载，已完成的文件会保留');
   for (const controller of job.controllers) controller.abort();
   if (job.view.status === 'queued') this.finish(job);
  }
  return this.get(id);
 }
 private log(job: InternalJob, level: DownloadJob['logs'][number]['level'], message: string) {
  job.view.logs.push({time: Date.now(), level, message}); job.touchedAt = Date.now();
 }
 private finish(job: InternalJob) {
  if (job.view.cancelRequested) for (const file of job.view.files) if (file.status === 'pending' || file.status === 'running') file.status = 'cancelled';
  job.view.status = job.view.cancelRequested ? 'cancelled' : 'completed';
  const result = this.get(job.view.id);
  this.log(job, 'info', (job.view.cancelRequested ? '任务已取消' : '下载完成') + '：成功 ' + result.succeeded + '，失败 ' + result.failed + '，取消 ' + result.files.filter(file => file.status === 'cancelled').length);
 }
 private async pump() {
  if (this.pumping) return;
  this.pumping = true;
  try {
   while (this.queue.length) {
    const job = this.jobs.get(this.queue.shift()!);
    if (!job || job.view.status !== 'queued') continue;
    job.view.status = 'running';
    let nextIndex = 0;
    const worker = async () => {
     while (!job.view.cancelRequested) {
      const index = nextIndex++;
      const file = job.view.files[index];
      if (!file) return;
      file.status = 'running';
      this.log(job, 'info', '[' + (index + 1) + '/' + job.view.total + '] 开始下载 ' + file.url);
      try {
       await this.download(job, file);
       file.status = 'completed'; this.log(job, 'success', '已保存 ' + file.outputName + '（' + file.bytes + ' 字节）');
      } catch (error) {
       if (job.view.cancelRequested) return;
       file.status = 'failed'; file.error = errorText(error);
       this.log(job, 'error', '下载失败 ' + file.url + '：' + file.error);
      }
     }
    };
    try {
     await Promise.all(Array.from({length: Math.min(job.view.concurrency, job.view.total)}, () => worker()));
    } finally {this.finish(job);}
   }
  } finally {this.pumping = false;}
 }
 private async download(job: InternalJob, file: DownloadFile) {
  const controller = new AbortController(); job.controllers.add(controller);
  const timer = setTimeout(() => controller.abort(new Error('下载超时')), this.timeoutMs);
  let target: string | undefined;
  let response: Response | undefined;
  try {
   let url = file.url;
   for (let redirects = 0; ; redirects++) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('重定向地址必须使用 HTTP / HTTPS');
    response = await fetch(url, {signal: controller.signal, redirect: 'manual'});
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error('重定向响应缺少 Location');
    if (redirects >= 10) throw new Error('重定向次数超过 10 次');
    url = new URL(location, url).href;
   }
   if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + response.statusText);
   if (!response.body) throw new Error('下载响应没有文件内容');
   const length = Number(response.headers.get('content-length'));
   if (length > 0 && !response.headers.has('content-encoding')) file.totalBytes = length;
   const name = outputName(response, url), extension = path.extname(name), stem = name.slice(0, name.length - extension.length);
   let handle;
   for (let index = 0; index < 10000; index++) {
    controller.signal.throwIfAborted();
    const candidate = stem + (index ? '_' + index : '') + extension;
    const candidatePath = path.join(job.view.outputDirectory, candidate);
    try {handle = await fs.open(candidatePath, 'wx'); target = candidatePath; file.outputName = candidate; break;}
    catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;}
   }
   if (!handle) throw new Error('同名文件过多，请更换输出目录');
   const progress = new Transform({transform(chunk, _encoding, callback) {file.bytes += chunk.length; callback(null, chunk);}});
   try {
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), progress, createWriteStream(target!, {fd: handle.fd, autoClose: false}), {signal: controller.signal});
    controller.signal.throwIfAborted();
   } finally {await handle.close();}
  } catch (error) {
   await response?.body?.cancel().catch(() => {});
   if (target) await fs.unlink(target).catch(() => {});
   throw error;
  } finally {clearTimeout(timer); job.controllers.delete(controller);}
 }
}
