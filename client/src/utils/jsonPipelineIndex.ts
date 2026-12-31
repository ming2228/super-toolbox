import {inlineReplay} from "./jsonInlineReplay.ts";
import {measureMembers} from "./jsonMetrics.ts";
import type {PageIndex} from "./jsonPages.ts";

export const pipelineIndex=new WeakMap<Blob,PageIndex>();
const leases=new WeakMap<Blob,()=>void>();
// Oversized members may be returned via Blob.slice. Keep the source lease
// alive even if the history entry holding the original snapshot is evicted.
const backingSources=new WeakMap<Blob,Blob>();
export function retainPipelineSource(result:Blob,source:Blob) {
	if(leases.has(source)) backingSources.set(result,source);
}

const directory="json-script-tmp-v1";
const lock=(name:string)=>directory+"/"+name;
const cleanup=typeof FinalizationRegistry==="function" ? new FinalizationRegistry<()=>void>(fn=>fn()) : undefined;

export function releasePipelineFile(blob:Blob) {
	leases.get(blob)?.();
	leases.delete(blob);
	cleanup?.unregister(blob);
}

export function importPipelineResult(content:string|Blob) {
	return typeof content==="string" ? new Blob([content]) : content;
}

// OPFS files back only live session documents. A Web Lock prevents another
// tab's recovery sweep from removing a file that is still in use.
async function sweep(dir:FileSystemDirectoryHandle) {
	for await(const name of (dir as FileSystemDirectoryHandle & {keys():AsyncIterable<string>}).keys()) {
		if(!/^[a-f0-9-]{36}$/.test(name)) continue;
		await navigator.locks.request(lock(name),{ifAvailable:true},async held=>{
			if(held) await dir.removeEntry(name).catch(()=>{});
		});
	}
}
export async function recoverPipelineFiles() {
	if(typeof navigator==="undefined" || !navigator.locks || !navigator.storage?.getDirectory) return;
	try {
		const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(directory);
		await sweep(dir);
	} catch { /* Missing directory or storage unavailable. */ }
}

// Terminating the worker may release its exclusive handle asynchronously.
// Keep our Web Lock through the retries. A later sweep handles persistent errors.
async function removeTemporary(dir:FileSystemDirectoryHandle,name:string) {
	for(const delay of [0,50,150,400]) {
		if(delay) await new Promise(resolve=>setTimeout(resolve,delay));
		try {await dir.removeEntry(name);return;}
		catch(error) {if(error instanceof DOMException && error.name==="NotFoundError") return;}
	}
}

export async function temporaryOutput(expectedBytes:number) {
	if(expectedBytes<=10*1024*1024) return;
	if(typeof navigator==="undefined" || !navigator.locks || !navigator.storage?.getDirectory || !crypto.randomUUID) return;
	// The quota is an estimate, not a reservation. Avoid opening an output
	// that already exceeds it. Storage can still run out during a write.
	const estimate=await navigator.storage.estimate?.().catch(()=>undefined);
	if(estimate?.quota!==undefined && estimate.usage!==undefined &&
		estimate.quota-estimate.usage<expectedBytes+(8<<20)) return;
	const dir=await navigator.storage.getDirectory().then(root=>root.getDirectoryHandle(directory,{create:true})).catch(()=>undefined);
	if(!dir) return;

	const name=crypto.randomUUID();
	let unlock!:()=>void;
	const done=new Promise<void>(resolve=>{unlock=resolve;});
	const held=await new Promise<boolean>((resolve,reject)=>{
		void navigator.locks.request(lock(name),()=>{resolve(true);return done;}).catch(reject);
	}).catch(()=>false);
	if(!held) return;
	let closed=false;
	const release=()=>{
		if(closed) return;
		closed=true;
		void removeTemporary(dir,name).finally(unlock);
	};
	try {
		const handle=await dir.getFileHandle(name,{create:true});
		if(!handle.createWritable){release();return;}
		return {handle,release,retain:(blob:Blob)=>{
			leases.set(blob,release);
			cleanup?.register(blob,release,blob);
		}};
	} catch {release();return;}
}

export async function temporaryWriter(expectedBytes:number) {
	const output=await temporaryOutput(expectedBytes);
	if(!output) return;
	try {return {...output,writer:await output.handle.createWritable()};}
	catch {output.release();return;}
}

// Binary envelope: little-endian metadata length, UTF-8 page index, JSON bytes.
// Rebase the existing index in one pass over the pages, even for UTF-8
// replacements. Raw pages and oversized results require fresh boundaries.
function rebase(index:PageIndex,patches:[number,string][],values:string[]) {
	if(!index.array && !index.object) return false;
	let cursor=0,delta=0;
	const encoder=new TextEncoder();
	for(const [i,[a,b]] of index.ranges.entries()) {
		const start=a+delta;
		while(cursor<patches.length && patches[cursor][0]<b) {
			const at=patches[cursor][0];
			if(at<a || at+4>b) return false;
			const raw=values[cursor++];
			delta+=encoder.encode(raw).length-4;
			if(index.metrics) index.metrics[i][1]+=measureMembers(raw)[1]-1;
		}
		if(b+delta-start>1024*1024) return false;
		index.ranges[i]=[start,b+delta];
	}
	return cursor===patches.length;
}

type Header={inline?:number;projected?:boolean;index:PageIndex;size:number;stats?:Omit<import("./jsonPipeline.ts").PipelineStats,"transformReplay">&{object:boolean};patches?:[number,string][]};
export async function receivePipeline(stream:ReadableStream<Uint8Array>, signal:AbortSignal, temporary:boolean,
	replay?:(header:Header)=>Promise<string[]>) {
	let byob:ReadableStreamBYOBReader|undefined;
	try {byob=stream.getReader({mode:"byob"});} catch(error) {
		if(!(error instanceof TypeError)) throw error;
	}
	const reader=byob ? undefined : stream.getReader();
	const active=byob ?? reader!;
	let pending=new Uint8Array(0) as Uint8Array;
	const take=async(n:number,bytes=new Uint8Array(n))=>{
		for(let pos=0;pos<n;){
			signal.throwIfAborted();
			if(byob) {
				// Ownership passes to the reader. Older engines can ignore min
				// and return a short read, so always assemble the entire view.
				const view=bytes.subarray(pos,n);
				const part=await (byob as ReadableStreamBYOBReader & {
					read(v:Uint8Array,options:{min:number}):Promise<ReadableStreamReadResult<Uint8Array>>;
				}).read(view,{min:view.byteLength});
				if(part.done || !part.value.length) throw Error("JSON 结果不完整");
				bytes=new Uint8Array(part.value.buffer as ArrayBuffer,0,n);
				pos+=part.value.length;
				continue;
			}
			if(!pending.length) {
				const part=await reader!.read();
				if(part.done) throw Error("JSON 结果不完整");
				pending=part.value;
			}
			const count=Math.min(pending.length,n-pos);
			bytes.set(pending.subarray(0,count),pos);
			pending=pending.subarray(count);
			pos+=count;
		}
		return bytes;
	};
	let output:Awaited<ReturnType<typeof temporaryWriter>>;
	let writer:FileSystemWritableFileStream|undefined;
	try {
		const n=new DataView((await take(4)).buffer).getUint32(0,true);
		if(n>8*1024*1024) throw Error("JSON 索引过大");
		const header=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(await take(n))) as Header;
		const {index,size,patches=[],inline=0}=header;
		if(!Array.isArray(patches)||patches.length>1024||patches.some(([at,row],i)=>
			!Number.isSafeInteger(at)||at<(i?patches[i-1][0]+4:1)||at+4>=size||typeof row!=="string"))
			throw Error("JSON 补算位置无效");
		if(!Number.isSafeInteger(size)||size<2||size>0xffffffff||!index?.ranges?.length ||
			index.ranges.some(([a,b],i)=>!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<0||b<a||b>size||(i>0 && a<index.ranges[i-1][1])))
			throw Error("JSON 结果索引无效");
		if(!Number.isSafeInteger(inline)||inline<0||inline>2000000||(inline && (patches.length || !replay)))
			throw Error("JSON 补算表无效");
		const values=inline ? [] : await replay?.(header)??[];
		if(values.length!==patches.length) throw Error("JSON 补算结果不完整");
		signal.throwIfAborted();
		if(temporary) output=await temporaryWriter(size);
		writer=output?.writer;
		const parts:Blob[]=[];
		let expected=size,valid=true;
		if(inline) {
			const result=await inlineReplay(index,size,inline,signal,take,
				rows=>replay!({...header,patches:rows}),async bytes=>{
					if(writer) await writer.write(bytes);
					else parts.push(new Blob([bytes]));
				});
			expected=result.size;
			valid=result.valid && !!header.projected;
		} else {
			// FileSystemWritableFileStream.write resolves after consuming the view.
			// Refill the same buffer for each write, including the short tail.
			let buffer=new Uint8Array(Math.min(size,(writer ? 4 : 2)*1024*1024));
			for(let left=size;left>0;) {
				const n=Math.min(left,buffer.byteLength);
				const bytes=await take(n,buffer.subarray(0,n));
				if(writer) await writer.write(bytes);
				else parts.push(new Blob([bytes]));
				left-=bytes.length;
				buffer=bytes;
			}
		}
		if(pending.length || !(await (byob ? byob.read(new Uint8Array(1)) : reader!.read())).done) throw Error("JSON 结果长度不匹配");
		await writer?.close();
		signal.throwIfAborted();
		let blob=output ? await output.handle.getFile() : new Blob(parts,{type:"application/json"});
		if(blob.size!==expected) throw Error("JSON 结果不完整");
		if(patches.length) {
			// Slice by original offsets before applying byte and line deltas.
			const pieces:BlobPart[]=[];
			let last=0;
			for(const [i,[at]] of patches.entries()) {
				signal.throwIfAborted();
				if(await blob.slice(at,at+4).text()!=="null") throw Error("JSON 补算占位不匹配");
				pieces.push(blob.slice(last,at),values[i]);
				last=at+4;
			}
			pieces.push(blob.slice(last));
			blob=new Blob(pieces,{type:"application/json"});
		}
		if(valid && (!patches.length || rebase(index,patches,values))) pipelineIndex.set(blob,index);
		output?.retain(blob);
		return blob;
	} catch(error) {
		await writer?.abort().catch(()=>{});
		output?.release();
		await active.cancel().catch(()=>{});
		throw error;
	} finally {active.releaseLock();}
}
