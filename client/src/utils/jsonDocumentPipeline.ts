import {receivePipeline,pipelineIndex} from "./jsonPipelineIndex.ts";
import {sparsePreview} from "./jsonSparsePreview.ts";
import {apiUrl} from "../http/apiBase.ts";
import http from "../http/defaultInstance.ts";
import type {JsonEditFileDto} from "../http/jsonEditor.ts";
import {localPipelineBlob,diskPreviewRevision,stageLocalDocument,verifyLocal} from "./jsonLocal.ts";
import {delimiters,readPage,loadMetrics} from "./largeJson.tsx";
import {runPipeline,type PipelineSpec,type NativeIndex} from "./jsonPipeline.ts";
import {scan} from "./jsonCompute.ts";
import {MiB} from "./jsonPages.ts";
import {randomId} from "./randomId.ts";
import {uploadPages} from "./jsonTransfer.ts";
import {rememberSource} from "./jsonPageCache.ts";
import type {JsonEditorFile} from "./jsonFile.ts";
import {updateFile} from "./jsonEditorStorage.ts";
import {waitPrefs} from "./jsonPreferences.ts";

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
	const parts:BlobPart[]=[open];
	// Bound concurrent requests and keep page order independent of response order.
	const width=file.local ? 1 : 4;
	for(let i=0;i<meta.parts;i+=width) {
		signal.throwIfAborted();
		const batch=await Promise.all(Array.from({length:Math.min(width,meta.parts-i)},async(_,offset)=>
			new Blob([await readPage(id,meta,i+offset)])));
		for(const page of batch) {
			if(parts.length>1 && open) parts.push(",");
			parts.push(page);
		}
	}
	parts.push(close);
	return new Blob(parts);
}

export async function previewDocument(file:JsonEditorFile,spec:PipelineSpec,signal:AbortSignal,action:"create"|"apply"="apply") {
	let index:NativeIndex|undefined;
	const {id}=file;
	if(file.large && (!file.local || file.local==="disk")) {
		await waitPrefs(id);
		const revision=file.local ? diskPreviewRevision(id) : file.large.revision;
		if(revision!==undefined) {
			const base=file.local ? apiUrl("/jsonEditor/local/files/"+encodeURIComponent(id)) : large(id);
			const {filter,sort,desc,lang}=spec;
			const transform=spec.transform.length<=4096 ? spec.transform : undefined;
			const streamResult=transform!==undefined && file.large.bytes>10*MiB && typeof ReadableStream!=="undefined";
			type Result=NativeIndex|{fallback:true}|{transformed:string};
			let binary=false;
			const response=await http.post<Result|ReadableStream<Uint8Array>>(base+"/preview",{revision,filter,sort,desc,lang,transform,streamResult},
				{signal,timeout:0,adapter:"fetch",fetchOptions:{redirect:"error"},...(streamResult ? {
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
				if(binary) return {after:await receivePipeline(response.result,signal,action==="create"),before:undefined};
				packet=await new Response(response.result).json();
			} else packet=response as AppClient.Result<Result>;
			if(!packet.success) throw Error(packet.message || "索引计算失败");
			if("transformed" in packet.result) {
				return {after:new Blob([packet.result.transformed],{type:"application/json"}),before:undefined};
			}
			if(!("fallback" in packet.result)) index=packet.result;
		}
	}
	// Only cloud files have immutable, revision-checked pages for lazy undo.
	// Local files may disappear or change, so snapshot them during preview.
	const meta=file.large;
	if(index && !file.local && meta && (meta.array || meta.object) && !spec.transform && index.ids.length<=16384) {
		const metrics=await loadMetrics(id,meta);
		const after=await sparsePreview(index,metrics,page=>readPage(id,meta,page),signal);
		if(after) return {after,before:undefined};
	}
	const before=await documentBlob(file,signal,action==="create");
	signal.throwIfAborted();
	return {before:action==="apply"?before:undefined,after:await runPipeline(before,spec,signal,index,action==="create")};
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
