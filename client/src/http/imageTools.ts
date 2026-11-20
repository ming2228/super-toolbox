import type {BatchSettings,ImageBatchJob} from '../../../shared/imageBatch.ts';
import http from './defaultInstance.ts';
import {apiUrl} from './apiBase.ts';
import type {ImagePalette} from '../../../shared/imageColorReplace.ts';
const base=apiUrl('/imageTools/batches');
export const imageBatchApi={
 colorReference:(file:File,signal:AbortSignal)=>{
  const form=new FormData();form.append('file',file);
  return http.post<{palette:ImagePalette;preview:{width:number;height:number;data:number[]}}>(apiUrl('/imageTools/colors/preview'),form,{signal,timeout:0});
 },
 create:(settings:BatchSettings,outputDirectory:string)=>http.post<ImageBatchJob>(base,{settings,outputDirectory}),
 upload:(id:string,file:File,signal:AbortSignal,onProgress:(percent:number)=>void)=>{
  const form=new FormData();form.append('file',file);
  return http.post<ImageBatchJob>(`${base}/${id}/files`,form,{signal,timeout:0,onUploadProgress:event=>{if(event.total)onProgress(Math.round(event.loaded/event.total*100));}});
 },
 start:(id:string)=>http.post<ImageBatchJob>(`${base}/${id}/start`),
 get:(id:string)=>http.get<ImageBatchJob>(`${base}/${id}`),
 cancel:(id:string)=>http.post<ImageBatchJob>(`${base}/${id}/cancel`)
};
