import type {FastifyInstance} from 'fastify';
import {Result} from '../entity/Result.js';
import {BatchDownloadManager} from '../utils/batchDownloadJobs.js';

const defaultManager = new BatchDownloadManager();
export async function batchDownloadRoutes(app: FastifyInstance, options: {manager?: BatchDownloadManager} = {}) {
 const manager = options.manager ?? defaultManager;
 const respond = async (action: () => unknown | Promise<unknown>) => {
  try {return Result.ok(await action());}
  catch (error) {return Result.error((error as {statusCode?: number}).statusCode ?? 400, error instanceof Error ? error.message : '批量下载失败');}
 };
 app.post('/jobs', request => respond(() => {
  const body = request.body as {input?: unknown; outputDirectory?: unknown; concurrency?: unknown} | undefined;
  return manager.create(body?.input, body?.outputDirectory, body?.concurrency);
 }));
 app.get<{Params: {id: string}}>('/jobs/:id', request => respond(() => manager.get(request.params.id)));
 app.post<{Params: {id: string}}>('/jobs/:id/cancel', request => respond(() => manager.cancel(request.params.id)));
}
