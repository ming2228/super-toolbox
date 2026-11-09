import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {Readable,PassThrough} from 'node:stream';
import sharp from 'sharp';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import {createBatchSettings} from '../../shared/imageBatch.ts';
import {ImageBatchManager} from '../src/utils/imageBatchJobs.ts';
import {imageToolsRoutes} from '../src/routes/imageTools.ts';

async function fixture(run:(root:string,output:string)=>Promise<void>) {
 const root=await fs.mkdtemp(path.resolve('temp/image-batch-test-')),output=path.join(root,'out');
 await fs.mkdir(output);
 try {await run(root,output);} finally {assert.ok(path.resolve(root).startsWith(path.resolve('temp')+path.sep));await fs.rm(root,{recursive:true,force:true});}
}
async function png(){return sharp({create:{width:8,height:4,channels:4,background:'#ff0000'}}).png().toBuffer();}
async function finished(manager:ImageBatchManager,id:string) {
 const limit=Date.now()+5000;
 while(Date.now()<limit) {const job=manager.get(id);if(job.status==='completed'||job.status==='cancelled')return job;await new Promise(resolve=>setTimeout(resolve,5));}
 throw new Error('batch did not finish');
}
describe('image batch jobs',()=>{
 it('marks accepted files cancelled when cancellation happens during the next upload',async()=>fixture(async(root,output)=>{
  const manager=new ImageBatchManager({temporaryRoot:root}),job=await manager.create(createBatchSettings(),output);
  await manager.upload(job.id,Readable.from(await png()),'accepted.png');
  const held=new PassThrough(),pending=manager.upload(job.id,held,'held.png');held.write(await png());
  const cancelling=await manager.cancel(job.id);assert.equal(cancelling.cancelRequested,true);
  held.end();await assert.rejects(pending,/取消/);
  const result=manager.get(job.id);assert.equal(result.status,'cancelled');
  assert.deepEqual(result.files.map(file=>file.status),['cancelled']);
  assert.deepEqual(await fs.readdir(output),[]);
 }));
 it('evicts old finished tasks instead of blocking a new batch after twenty runs',async()=>fixture(async(root,output)=>{
  const manager=new ImageBatchManager({temporaryRoot:root});let first='';
  for(let index=0;index<21;index++){const job=await manager.create(createBatchSettings(),output);if(!first)first=job.id;await manager.cancel(job.id);}
  assert.throws(()=>manager.get(first),/不存在|过期/);
 }));
 it('writes every result without overwriting duplicate filenames and cleans staging',async()=>fixture(async(root,output)=>{
  await fs.writeFile(path.join(output,'a.png'),'existing');
  const manager=new ImageBatchManager({temporaryRoot:root});
  const job=await manager.create(createBatchSettings(),output);
  await manager.upload(job.id,Readable.from(await png()),'../a.png');
  await manager.upload(job.id,Readable.from(await png()),'C:\\fakepath\\a.png');
  manager.start(job.id);
  const result=await finished(manager,job.id);
  assert.equal(result.succeeded,2);
  assert.deepEqual(result.files.map(file=>file.outputName),['a_1.png','a_2.png']);
  assert.equal(await fs.readFile(path.join(output,'a.png'),'utf8'),'existing');
  assert.deepEqual((await fs.readdir(root)).sort(),['out']);
 }));
 it('continues after invalid images and reports per-file errors',async()=>fixture(async(root,output)=>{
  const manager=new ImageBatchManager({temporaryRoot:root});const job=await manager.create(createBatchSettings(),output);
  await manager.upload(job.id,Readable.from(Buffer.from('bad image')),'bad.png');
  await manager.upload(job.id,Readable.from(await png()),'ok.png');manager.start(job.id);
  const result=await finished(manager,job.id);
  assert.equal(result.failed,1);assert.equal(result.succeeded,1);assert.equal(result.processed,2);
  assert.equal(result.files[0].status,'failed');assert.ok(result.files[0].error);
  assert.equal((await sharp(path.join(output,'ok.png')).metadata()).width,8);
 }));
 it('cancels in-flight processing before output is committed and skips subsequent files',async()=>fixture(async(root,output)=>{
  let resume!:()=>void,entered!:()=>void;
  const barrier=new Promise<void>(resolve=>{resume=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
  const manager=new ImageBatchManager({temporaryRoot:root,processor:async()=>{entered();await barrier;return {data:await png(),width:8,height:4,extension:'.png'};}});
  const job=await manager.create(createBatchSettings(),output);
  await manager.upload(job.id,Readable.from(await png()),'a.png');await manager.upload(job.id,Readable.from(await png()),'b.png');
  manager.start(job.id);await started;await manager.cancel(job.id);resume();
  const result=await finished(manager,job.id);
  assert.equal(result.status,'cancelled');assert.deepEqual(result.files.map(file=>file.status),['cancelled','cancelled']);
  assert.deepEqual(await fs.readdir(output),[]);assert.deepEqual(await fs.readdir(root),['out']);
 }));
 it('validates directories, state transitions and truncated uploads',async()=>fixture(async(root,output)=>{
  const manager=new ImageBatchManager({temporaryRoot:root});
  await assert.rejects(()=>manager.create(createBatchSettings(),'relative/path'),/绝对路径/);
  const job=await manager.create(createBatchSettings(),output);
  assert.throws(()=>manager.start(job.id),/图片/);
  const stream=Object.assign(Readable.from(await png()),{truncated:true});
  await assert.rejects(()=>manager.upload(job.id,stream,'a.png'),/大小|上传/);
  assert.equal(manager.get(job.id).total,0);
  await manager.cancel(job.id);
  await assert.rejects(()=>manager.upload(job.id,Readable.from('x'),'b.png'),/状态|取消/);
  assert.throws(()=>manager.get('missing'),/不存在/);
 }));
});
describe('image batch routes',()=>{
 it('accepts multipart originals and runs a directory-output task',async()=>fixture(async(root,output)=>{
  const manager=new ImageBatchManager({temporaryRoot:root});const app=Fastify();
  await app.register(multipart);await app.register(imageToolsRoutes,{prefix:'/imageTools',manager});
  try {
   const created=(await app.inject({method:'POST',url:'/imageTools/batches',payload:{settings:createBatchSettings(),outputDirectory:output}})).json();
   assert.equal(created.code,200);const id=created.result.id;
   const boundary='batch-test';const payload=Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.png"\r\nContent-Type: image/png\r\n\r\n`),await png(),Buffer.from(`\r\n--${boundary}--\r\n`)]);
   const upload=(await app.inject({method:'POST',url:`/imageTools/batches/${id}/files`,headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload})).json();
   assert.equal(upload.code,200);assert.equal(upload.result.total,1);
   assert.equal((await app.inject({method:'POST',url:`/imageTools/batches/${id}/start`})).json().code,200);
   await finished(manager,id);
   const result=(await app.inject({method:'GET',url:`/imageTools/batches/${id}`})).json().result;
   assert.equal(result.succeeded,1);assert.equal((await sharp(path.join(output,'test.png')).metadata()).height,4);
   const invalid=(await app.inject({method:'POST',url:'/imageTools/batches',payload:{settings:{format:'bogus'},outputDirectory:output}})).json();
   assert.equal(invalid.code,400);
  } finally {await app.close();}
 }));
});
