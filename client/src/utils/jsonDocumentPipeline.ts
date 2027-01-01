import {timedIO} from "./jsonPipelineReader.ts";
import {AxiosError,AxiosHeaders,type AxiosAdapter} from "axios";
import {receivePipeline,pipelineIndex,temporaryWriter,releasePipelineFile} from "./jsonPipelineIndex.ts";
import {sparsePreview} from "./jsonSparsePreview.ts";
import {apiUrl} from "../http/apiBase.ts";
import http from "../http/defaultInstance.ts";
import type {JsonEditFileDto} from "../http/jsonEditor.ts";
import {localPipelineBlob,diskPreviewRevision,stageLocalDocument,verifyLocal} from "./jsonLocal.ts";
import {delimiters,readPage,loadMetrics} from "./largeJson.tsx";
import {runPipeline,type PipelineSpec,type NativeIndex,type PipelineStats} from "./jsonPipeline.ts";
import {scan} from "./jsonCompute.ts";
import {MiB} from "./jsonPages.ts";
import {randomId} from "./randomId.ts";
import {uploadPages} from "./jsonTransfer.ts";
import {rememberSource} from "./jsonPageCache.ts";
import type {JsonEditorFile} from "./jsonFile.ts";
import {updateFile} from "./jsonEditorStorage.ts";
import {waitPrefs} from "./jsonPreferences.ts";

// Keep the account/service interceptors. Axios' standard cancellable stream
// wrapper slices and copies chunks and removes the native BYOB interface.
// This adapter handles only our JSON POST (no arbitrary methods or redirects).
const streamPost:AxiosAdapter=async config=>{
	const response=await fetch(config.url!,{
		method:"POST",body:config.data,signal:config.signal as AbortSignal,
		headers:config.headers.toJSON(true) as Record<string,string>,redirect:"error"
	});
	const result={config,status:response.status,statusText:response.statusText,
		headers:new AxiosHeaders(Object.fromEntries(response.headers)),data:response.body};
	if(!response.ok || !response.body) {
		await response.body?.cancel().catch(()=>{});
		throw new AxiosError("JSON 结果请求失败（"+response.status+"）",undefined,config,undefined,result);
	}
	return result;
};

export const documentVersion=(file:JsonEditorFile)=>file.large ? String(file.large.revision) : file.textVersion;
const large=(id:string)=>apiUrl("/jsonEditor/large/"+encodeURIComponent(id));

export async function documentBlob(file:JsonEditorFile,signal:AbortSignal,reuse=false) {
	const {id,large:meta}=file;
	if(!meta) return new Blob([file.content]);
	if(reuse && file.local) {
		const source=await localPipelineBlob(id,signal,meta.revision);
		if(source) return source;
	}
	const [open,close]=delimiters(meta);
	// Undo must survive external edits. Snapshot the actual pages in a
	// separate leased file, never a slice of the mutable local original.
	const output=reuse ? undefined : await temporaryWriter(meta.bytes,signal);
	const wait=<T>(work:Promise<T>)=>timedIO(work,45000,signal,"创建 JSON 快照超时");
	const parts:BlobPart[]=[open];
	let bytes=open.length,written=0;
	const width=file.local ? 1 : 4;
	try {
		for(let i=0;i<meta.parts;i+=width) {
			signal.throwIfAborted();
			const batch=await Promise.all(Array.from({length:Math.min(width,meta.parts-i)},async(_,offset)=>
				new Blob([await wait(readPage(id,meta,i+offset))])));
			for(const [offset,page] of batch.entries()) {
				if(i+offset>0 && open) {parts.push(",");bytes++;}
				parts.push(page);
				bytes+=page.size;
			}
			if(output && bytes>=4*MiB) {
				await wait(output.writer.write(new Blob(parts)));
				written+=bytes;
				parts.length=0;
				bytes=0;
			}
		}
		parts.push(close);
		if(!output) return new Blob(parts);
		signal.throwIfAborted();
		await wait(output.writer.write(new Blob(parts)));
		await wait(output.writer.close());
		const blob=await wait(output.handle.getFile());
		if(blob.size!==written+bytes+close.length) throw Error("原文快照不完整");
		signal.throwIfAborted();
		output.retain(blob);
		return blob;
	} catch(error) {
		void output?.writer.abort().catch(()=>{});
		output?.release();
		throw error;
	}
}

async function replay(worker:Worker,data:import("./jsonReplay.worker.ts").Replay,signal:AbortSignal) {
	signal.throwIfAborted();
	let timer:ReturnType<typeof setTimeout>|undefined;
	let abort=()=>{};
	try {
		return await new Promise<string[]>((resolve,reject)=>{
			abort=()=>reject(signal.reason);
			signal.addEventListener("abort",abort,{once:true});
			timer=setTimeout(()=>reject(Error("原语言补算超时（15 秒）")),15000);
			worker.onerror=e=>reject(Error(e.message||"原语言补算失败"));
			worker.onmessageerror=()=>reject(Error("原语言补算结果无效"));
			worker.onmessage=({data})=>data.error?reject(Error(data.error)):resolve(data.replies);
			worker.postMessage(data);
		});
	} finally {
		clearTimeout(timer);
		worker.onmessage=worker.onerror=worker.onmessageerror=null;
		signal.removeEventListener("abort",abort);
	}
}

export async function previewDocument(file:JsonEditorFile,spec:PipelineSpec,signal:AbortSignal,action:"create"|"apply"="apply",stats:Partial<PipelineStats>={}) {
	let index:NativeIndex|undefined;
	const {id}=file;
	if(file.large && (!file.local || file.local==="disk")) {
		await waitPrefs(id);
		const revision=file.local ? diskPreviewRevision(id) : file.large.revision;
		if(revision!==undefined) {
			const base=file.local ? apiUrl("/jsonEditor/local/files/"+encodeURIComponent(id)) : large(id);
			const {filter,sort,desc,lang}=spec;
			const transform=spec.transform.length<=4096 ? spec.transform : undefined;
			const streamResult=transform!==undefined && typeof ReadableStream!=="undefined" && (file.large.bytes>10*MiB || !!filter || !!sort || !!transform);
			type Result=NativeIndex|{fallback:true}|{transformed:string;stats?:PipelineStats}|{selectionRows:string[];object:boolean;length:number;continuation?:string};
			let selectionAnswers:string[]|undefined;
			let continuation:string|undefined,worker:Worker|undefined;
			const sandbox=()=>worker??=new Worker(new URL("./jsonReplay.worker.ts",import.meta.url),{type:"module"});
			const timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone;
			try {
				for(;;) {
					let binary=false;
					const response=await http.post<Result|ReadableStream<Uint8Array>>(base+"/preview",{revision,filter,sort,desc,lang,transform,streamResult,rowReplay:true,batchReplay:streamResult,selectionAnswers,continuation,timeZone},
						{signal,timeout:0,adapter:streamResult ? streamPost : "fetch",fetchOptions:{redirect:"error"},...(streamResult ? {
							responseType:"stream" as const,
							transformResponse:(data:unknown,headers:Record<string,unknown>)=>{
								binary=headers["content-type"]==="application/x-toolbox-json-result";
								return data;
							}
						}:{})});
					signal.throwIfAborted();
					if(!response.success) throw Error(response.message || "索引计算失败");
					let packet:AppClient.Result<Result>;
					if(streamResult && response.result instanceof ReadableStream) {
						if(binary) return {after:await receivePipeline(response.result,signal,true,async header=>{
							const {patches=[],stats:info,inline}=header;
							if(info) Object.assign(stats,info,{transformReplay:inline||patches.length});
							if(!patches.length) return [];
							if(!info || !transform) throw Error("缺少转换补算信息");
							return replay(sandbox(),{spec,object:info.object,length:info.total,rows:patches.map(p=>p[1]),transform:true},signal);
						}),before:undefined};
						packet=await new Response(response.result).json();
					} else packet=response as AppClient.Result<Result>;
					if(!packet.success) throw Error(packet.message || "索引计算失败");
					if("selectionRows" in packet.result) {
						if(selectionAnswers && (!continuation || !packet.result.continuation || continuation===packet.result.continuation)) throw Error("过滤排序补算未完成");
						continuation=packet.result.continuation;
						const {selectionRows:rows,object,length}=packet.result;
						selectionAnswers=await replay(sandbox(),{spec,object,length,rows,transform:false},signal);
						continue;
					}
					if("stats" in packet.result) Object.assign(stats,packet.result.stats,{transformReplay:0});
					if("transformed" in packet.result) {
						return {after:new Blob([packet.result.transformed],{type:"application/json"}),before:undefined};
					}
					if(!("fallback" in packet.result)) index=packet.result;
					break;
				}
			} finally {worker?.terminate();}
		}
	}
	// Only cloud files have immutable, revision-checked pages for lazy undo.
	// Local files may disappear or change, so snapshot them during preview.
	const meta=file.large;
	if(index && !file.local && meta && (meta.array || meta.object) && !spec.transform && index.ids.length<=16384) {
		const metrics=await loadMetrics(id,meta,signal);
		const after=await sparsePreview(index,metrics,page=>readPage(id,meta,page),signal);
		if(after) return {after,before:undefined};
	}
	const before=await documentBlob(file,signal,action==="create");
	try {
		signal.throwIfAborted();
		return {before:action==="apply"?before:undefined,after:await runPipeline(before,spec,signal,index,true,stats)};
	} catch(error) {
		// No history entry owns this private snapshot if preview failed.
		// Create may reuse the live source, which must remain readable.
		if(action==="apply") releasePipelineFile(before);
		throw error;
	}
}

export async function replaceDocument(file:JsonEditorFile,blob:Blob,before?:Blob):Promise<JsonEditorFile> {
	const expected=documentVersion(file);
	if(!expected) throw Error("缺少文档版本，请重新打开文件");
	if(file.local) {
		await verifyLocal(file.id);
		return stageLocalDocument(file.id,blob,expected,before);
	}
	const inline=blob.size<=8*MiB;
	if(inline && !file.large) return updateFile(file.id,{content:await blob.text()},file);
	const signal=new AbortController().signal;
	const index=inline ? {array:false,object:false,ranges:[[0,blob.size] as [number,number]],metrics:undefined}
		: pipelineIndex.get(blob) ?? await scan(blob,signal,()=>{});
	const base=large(randomId());
	try {
		await uploadPages(index.ranges.length,2,signal,async(i,stopped)=>{
			const text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await blob.slice(...index.ranges[i]).arrayBuffer());
			if(stopped()) return;
			const packet=await http.put(base+"/chunks/"+i,{text});
			if(!packet.success) throw Error(packet.message || "分块上传失败");
		},()=>{});
		const packet=await http.post<JsonEditFileDto>(base+"/finish",{
			name:file.name,replace:file.id,expectedRevision:file.large?.revision,expectedTextVersion:file.large?undefined:file.textVersion,
			parts:index.ranges.length,array:index.array,object:index.object,bytes:blob.size,inline
		},{timeout:0});
		if(!packet.success || packet.result?.id!==file.id) throw Error(packet.message || "替换文档失败");
		const saved=packet.result;
		if(saved.large) {
			saved.large.metrics=index.metrics;
			rememberSource(saved.large,blob,index.ranges);
		}
		return {id:saved.id,name:saved.name,content:saved.json_text,bytes:saved.bytes,updatedAt:saved.update_at*1000,
			large:saved.large,textVersion:saved.textVersion};
	} catch(error) {
		await http.delete(base).catch(()=>{});
		throw error;
	}
}
