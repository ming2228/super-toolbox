import wasmUrl from "./json-index.wasm?url";
import {sandbox} from "./jsonPipelineSandbox.ts";
import {processJson} from "./jsonPipelineCore.ts";
import type {PipelineReply, PipelineRequest, PipelineStats} from "./jsonPipeline.ts";
import type {PageIndex} from "./jsonPages.ts";

// The application tsconfig includes DOM, while synchronous OPFS is available
// only in dedicated workers. Probe this optional capability on the new file.
type SyncFile={
	write(data:Uint8Array<ArrayBuffer>,options:{at:number}):number;
	truncate?(size:number):void;
	flush():void;
	close():void;
};

async function openSync(handle:FileSystemFileHandle) {
	try {
		return await (handle as FileSystemFileHandle & {createSyncAccessHandle?():Promise<SyncFile>}).createSyncAccessHandle?.();
	} catch {
		return undefined;
	}
}

function reply(data:PipelineReply) {
	self.postMessage(data);
}

self.onmessage = async ({data:{source,spec,native,handle}}:MessageEvent<PipelineRequest>) => {
	let last=-Infinity;
	function progress(stage:string,force=false) {
		const now=performance.now();
		if(force || now-last>=500) {reply({progress:stage});last=now;}
	}
	let writer:FileSystemWritableFileStream|undefined;
	let sync:SyncFile|undefined;
	try {
		progress("加载 JSON 索引模块",true);
		let index:WebAssembly.Instance | undefined;
		const required=!native || !!spec.transform;
		if(required || (spec.sort && source.size>(10<<20))) {
			try {
				const response=await fetch(wasmUrl);
				if(!response.ok) throw Error("无法加载 JSON 索引模块");
				index=(await WebAssembly.instantiate(await response.arrayBuffer())).instance;
			} catch(error) {
				// Native sorting can always let the editor build its own page index.
				if(required) throw error;
			}
		}
		let execute:Awaited<ReturnType<typeof sandbox>> | undefined;
		if(handle) progress("打开结果文件",true);
		if(handle && spec.sort && !spec.transform) sync=await openSync(handle);
		if(handle && !sync) writer=await handle.createWritable().catch(()=>undefined);
		const useFile=!!(sync || writer);
		let written=0;
		const stats:Partial<PipelineStats>={};
		function recordWrite(size:number,start:number) {
			const ms=performance.now()-start;
			written+=size;
			stats.writeMs=(stats.writeMs??0)+ms;
			stats.maxWriteMs=Math.max(stats.maxWriteMs??0,ms);
			stats.writeCalls=(stats.writeCalls??0)+1;
			progress("写入结果文件");
		}
		let pages:PageIndex|undefined;
		function writeSync(position:number,data:Uint8Array<ArrayBuffer>) {
			// Do not replay a script or publish a private file after a short write.
			const start=performance.now();
			if(sync!.write(data,{at:position})!==data.byteLength) throw Error("JSON 结果写入不完整，请检查磁盘空间");
			recordWrite(data.byteLength,start);
		}
		const sink=useFile ? Object.assign(async(chunk:Blob)=>{
			if(sync) {
				// Sequential fallback (sparse or highly disordered selections).
				for(let pos=0;pos<chunk.size;pos+=1<<20) {
					writeSync(written,new Uint8Array(await chunk.slice(pos,pos+(1<<20)).arrayBuffer()));
				}
			} else {
				const start=performance.now();
				await writer!.write(chunk);
				recordWrite(chunk.size,start);
			}
		},{
			prepare:sync?.truncate ? (size:number)=>{
				if(size<(64<<20)) return;
				progress("设置结果文件长度",true);
				const start=performance.now();
				sync!.truncate!(size);
				stats.truncateMs=performance.now()-start;
			} : undefined,
			appendBytes:sync ? (bytes:Uint8Array<ArrayBuffer>)=>writeSync(written,bytes) : undefined,
			writeAt:sync ? writeSync : async(position:number,data:Uint8Array<ArrayBuffer>)=>{
				const size=data.byteLength,start=performance.now();
				await writer!.write({type:"write",position,data});
				recordWrite(size,start);
			},
			reset:writer ? async()=>{
				await writer!.truncate(0);
				await writer!.seek(0);
				written=0;
			} : undefined
		}) : undefined;
		const result = await processJson(native ?? index!,source,spec,async (code,input) => {
			execute ??= await sandbox(spec.lang);
			reply({script:true});
			const output = await execute(code,input);
			reply({script:false});
			return output;
		},index,sink,stats,true,value=>{pages=value;},progress);
		if(sync) {
			progress("刷新结果文件",true);
			const start=performance.now();
			sync.flush();
			stats.flushMs=performance.now()-start;
		}
		if(useFile) {
			progress("关闭结果文件",true);
			const start=performance.now();
			if(sync) {sync.close();sync=undefined;}
			else await writer!.close();
			stats.closeMs=performance.now()-start;
			progress("读取结果文件",true);
		}
		const blob=useFile && handle ? await handle.getFile() : result;
		if(useFile && written!==blob.size) throw Error("JSON 结果不完整");
		reply({stats,result:blob,pages,inMemory:!useFile});
	} catch (error) {
		try {sync?.close();} catch { /* Preserve the original write error. */ }
		await writer?.abort().catch(()=>{});
		reply({error:error instanceof Error ? error.message : String(error)});
	}
};
