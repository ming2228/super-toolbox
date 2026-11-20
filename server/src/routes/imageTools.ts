import type {FastifyInstance} from 'fastify';
import type {} from '@fastify/multipart';
import {Result} from '../entity/Result.js';
import {ImageBatchManager,MAX_BATCH_FILE_BYTES} from '../utils/imageBatchJobs.js';
import {analyzeBatchColorReference} from '../utils/imageBatchProcess.js';

const defaultManager=new ImageBatchManager();
export async function imageToolsRoutes(app:FastifyInstance,options:{manager?:ImageBatchManager}={}) {
 const manager=options.manager ?? defaultManager;
 const respond=async(action:()=>unknown|Promise<unknown>)=>{
  try{return Result.ok(await action());}catch(error){return Result.error((error as {statusCode?:number}).statusCode ?? 400,error instanceof Error?error.message:'图片处理失败');}
 };
 app.post('/colors/preview',request=>respond(async()=>{
  const part=await request.file({limits:{fileSize:MAX_BATCH_FILE_BYTES,files:1}});
  if(!part) throw new Error('请选择参考图片');
  try {
   const data=await part.toBuffer();
   if(part.file.truncated || !data.length) throw new Error('参考图片为空或超过 64 MiB');
   return await analyzeBatchColorReference(data);
  } finally {part.file.resume();}
 }));
 app.post('/batches',request=>respond(()=>{
  const body=request.body as {settings?:unknown;outputDirectory?:unknown}|undefined;
  return manager.create(body?.settings,body?.outputDirectory);
 }));
 app.get<{Params:{id:string}}>('/batches/:id',request=>respond(()=>manager.get(request.params.id)));
 app.post<{Params:{id:string}}>('/batches/:id/files',request=>respond(async()=>{
  const part=await request.file({limits:{fileSize:MAX_BATCH_FILE_BYTES,files:1}});
  if(!part) throw new Error('请上传图片文件');
  try{return await manager.upload(request.params.id,part.file,part.filename);}catch(error){part.file.resume();throw error;}
 }));
 app.post<{Params:{id:string}}>('/batches/:id/start',request=>respond(()=>manager.start(request.params.id)));
 app.post<{Params:{id:string}}>('/batches/:id/cancel',request=>respond(()=>manager.cancel(request.params.id)));
}
