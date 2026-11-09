import fs from 'node:fs/promises';
import {createWriteStream,constants} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {setImmediate} from 'node:timers/promises';
import {validateBatchSettings,type BatchSettings,type ImageBatchJob,type BatchFileResult} from '../../../shared/imageBatch.js';
import {processBatchImage} from './imageBatchProcess.js';

export const MAX_BATCH_FILE_BYTES=64*1024*1024;
type InternalJob={view:ImageBatchJob;settings:BatchSettings;temporaryDirectory:string;inputs:Map<string,string>;uploads:number;touchedAt:number};
type Options={temporaryRoot?:string;processor?:typeof processBatchImage};
const basename=(name:string)=>path.posix.basename(name.replaceAll('\\','/')) || '图片';
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);

export class ImageBatchManager {
 private jobs=new Map<string,InternalJob>();
 private queue:string[]=[];
 private pumping=false;
 private temporaryRoot:string;
 private processor:typeof processBatchImage;
 constructor(options:Options={}) {this.temporaryRoot=path.resolve(options.temporaryRoot ?? os.tmpdir());this.processor=options.processor ?? processBatchImage;}

 async create(input:unknown,outputDirectory:unknown):Promise<ImageBatchJob> {
  const settings=validateBatchSettings(input);
  if(typeof outputDirectory!=='string' || !path.isAbsolute(outputDirectory.trim())) throw new Error('请选择输出目录的绝对路径');
  const output=await fs.realpath(outputDirectory.trim());
  if(!(await fs.stat(output)).isDirectory()) throw new Error('输出路径不是目录');
  await fs.access(output,constants.W_OK);
  for(const [id,job] of this.jobs) {
   if(Date.now()-job.touchedAt>3600000 && job.view.status!=='running' && job.view.status!=='queued' && !job.uploads) {await this.cleanup(job);this.jobs.delete(id);}
  }
  if(this.jobs.size>=20) {
   for(const [id,job] of this.jobs) {
    if(job.view.status==='completed'||job.view.status==='cancelled') {this.jobs.delete(id);if(this.jobs.size<20)break;}
   }
  }
  if(this.jobs.size>=20) throw new Error('进行中的任务数量已达上限，请稍后再试');
  const id=randomUUID(),temporaryDirectory=await fs.mkdtemp(path.join(this.temporaryRoot,'node-tools-images-'));
  const view:ImageBatchJob={id,status:'uploading',outputDirectory:output,files:[],total:0,processed:0,succeeded:0,failed:0,cancelRequested:false,createdAt:Date.now()};
  this.jobs.set(id,{view,settings,temporaryDirectory,inputs:new Map(),uploads:0,touchedAt:Date.now()});
  return this.get(id);
 }
 private require(id:string):InternalJob {const job=this.jobs.get(id);if(!job) throw Object.assign(new Error('图片处理任务不存在或已过期'),{statusCode:404});return job;}
 get(id:string):ImageBatchJob {
  const {view}=this.require(id);
  const succeeded=view.files.filter(file=>file.status==='completed').length,failed=view.files.filter(file=>file.status==='failed').length;
  return {...view,files:view.files.map(file=>({...file})),total:view.files.length,processed:succeeded+failed,succeeded,failed};
 }
 async upload(id:string,stream:Readable,name:string):Promise<ImageBatchJob> {
  const job=this.require(id);
  if(job.view.status!=='uploading' || job.view.cancelRequested) throw new Error('任务状态不允许上传，任务可能已取消');
  if(job.view.files.length+job.uploads>=1000) throw new Error('每个任务最多1000张图片');
  const fileId=randomUUID(),input=path.join(job.temporaryDirectory,fileId);
  job.uploads++;job.touchedAt=Date.now();
  let bytes=0;
  try {
   const limit=new Transform({transform(chunk,_encoding,callback){bytes+=chunk.length;callback(bytes>MAX_BATCH_FILE_BYTES?new Error('上传文件大小超过64 MiB'):null,chunk);}});
   await pipeline(stream,limit,createWriteStream(input,{flags:'wx'}));
   if((stream as Readable & {truncated?:boolean}).truncated || !bytes) throw new Error('上传文件为空或大小超过限制');
   if(job.view.cancelRequested) throw new Error('任务已取消');
   job.inputs.set(fileId,input);job.view.files.push({id:fileId,name:basename(name),status:'pending'});
   return this.get(id);
  } catch(error) {await fs.unlink(input).catch(()=>{});throw error;}
  finally {
   job.uploads--;
   if(job.view.cancelRequested && job.uploads===0 && job.view.status==='uploading') {
    for(const file of job.view.files) if(file.status==='pending') file.status='cancelled';
    await this.cleanup(job);job.view.status='cancelled';
   }
  }
 }
 start(id:string):ImageBatchJob {
  const job=this.require(id);
  if(job.view.status!=='uploading' || job.view.cancelRequested || job.uploads) throw new Error('任务状态不允许开始，请等待上传完成');
  if(!job.view.files.length) throw new Error('请先上传图片');
  job.view.status='queued';job.touchedAt=Date.now();this.queue.push(id);void this.pump();
  return this.get(id);
 }
 async cancel(id:string):Promise<ImageBatchJob> {
  const job=this.require(id);
  if(job.view.status==='completed' || job.view.status==='cancelled') return this.get(id);
  job.view.cancelRequested=true;job.touchedAt=Date.now();
  if(job.view.status!=='running' && !job.uploads) {
   for(const file of job.view.files) if(file.status==='pending') file.status='cancelled';
   await this.cleanup(job);job.view.status='cancelled';
  }
  return this.get(id);
 }
 private async pump() {
  if(this.pumping) return;
  this.pumping=true;
  try {
   while(this.queue.length) {
    const job=this.jobs.get(this.queue.shift()!);
    if(!job || job.view.status!=='queued') continue;
    job.view.status='running';
    try {
     for(const file of job.view.files) {
      await setImmediate();
      if(job.view.cancelRequested) break;
      file.status='running';
      try {
       const input=await fs.readFile(job.inputs.get(file.id)!);
       const result=await this.processor(input,job.settings);
       if(job.view.cancelRequested) break;
       file.outputName=await this.writeOutput(job,file,result.data,result.extension);
       file.width=result.width;file.height=result.height;file.status='completed';
      } catch(error) {
       if(job.view.cancelRequested) break;
       file.status='failed';file.error=errorText(error);
      } finally {const input=job.inputs.get(file.id);if(input) await fs.unlink(input).catch(()=>{});job.inputs.delete(file.id);}
      job.touchedAt=Date.now();
     }
    } catch(error) {
     for(const file of job.view.files) if(file.status==='pending'||file.status==='running') {file.status='failed';file.error=errorText(error);}
    } finally {
     if(job.view.cancelRequested) for(const file of job.view.files) if(file.status==='pending'||file.status==='running') file.status='cancelled';
     await this.cleanup(job);job.view.status=job.view.cancelRequested?'cancelled':'completed';job.touchedAt=Date.now();
    }
   }
  } finally {this.pumping=false;}
 }
 private async writeOutput(job:InternalJob,file:BatchFileResult,data:Buffer,extension:string):Promise<string> {
  let stem=basename(file.name).replace(/\.[^.]*$/,'').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/,'').slice(0,120) || '图片';
  if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem='_'+stem;
  for(let index=0;index<10000;index++) {
   if(job.view.cancelRequested) throw new Error('任务已取消');
   const name=`${stem}${index?'_'+index:''}${extension}`,target=path.join(job.view.outputDirectory,name);
   let handle;
   try {handle=await fs.open(target,'wx');} catch(error) {if((error as NodeJS.ErrnoException).code==='EEXIST')continue;throw error;}
   try {
    await handle.writeFile(data);await handle.close();
    if(job.view.cancelRequested) throw new Error('任务已取消');
    return name;
   } catch(error) {await handle.close().catch(()=>{});await fs.unlink(target).catch(()=>{});throw error;}
  }
  throw new Error('同名输出文件过多，请更换输出目录');
 }
 private async cleanup(job:InternalJob) {
  // Only remove the unique staging directory allocated by this manager.
  if(path.dirname(job.temporaryDirectory)!==this.temporaryRoot || !path.basename(job.temporaryDirectory).startsWith('node-tools-images-')) throw new Error('无效暂存路径');
  await fs.rm(job.temporaryDirectory,{recursive:true,force:true,maxRetries:3,retryDelay:50}).catch(()=>{});
  job.inputs.clear();
 }
}
