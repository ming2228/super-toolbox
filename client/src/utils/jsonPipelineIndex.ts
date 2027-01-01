import {Stall,timedIO} from "./jsonPipelineReader.ts";
import {inlineReplay} from "./jsonInlineReplay.ts";
import {measureMembers} from "./jsonMetrics.ts";
import type {PageIndex} from "./jsonPages.ts";

export const pipelineIndex=new WeakMap<Blob,PageIndex>();
type Lease={owners:number;release:()=>void};
const leases=new WeakMap<Blob,Lease>();
function dropOwner(lease:Lease) {
	if(--lease.owners===0) lease.release();
}
const cleanup=typeof FinalizationRegistry==="function" ? new FinalizationRegistry<Lease>(dropOwner) : undefined;

function registerOwner(blob:Blob,lease:Lease) {
	if(leases.has(blob)) return;
	lease.owners++;
	leases.set(blob,lease);
	cleanup?.register(blob,lease,blob);
}
// A Blob.slice may still depend on the same OPFS file after the source
// document has explicitly released its own handle.
export function retainPipelineSource(result:Blob,source:Blob) {
	const lease=leases.get(source);
	if(lease && cleanup) registerOwner(result,lease);
}

// Cloud metadata owns an independent, zero-copy view. Its lifetime follows
// the page cache rather than the local entry removed after publishing.
export function cachedPipelineSource(blob:Blob) {
	if(!cleanup || !leases.has(blob)) return blob;
	const view=blob.slice(0,blob.size,blob.type);
	retainPipelineSource(view,blob);
	return view;
}

const directory="json-script-tmp-v1";
const lock=(name:string)=>directory+"/"+name;

export function releasePipelineFile(blob:Blob) {
	const lease=leases.get(blob);
	if(!lease) return;
	leases.delete(blob);
	cleanup?.unregister(blob);
	dropOwner(lease);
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

function opening<T>(work:Promise<T>,signal?:AbortSignal) {
	return timedIO(work,45000,signal,"打开 JSON 临时文件超时");
}

export async function temporaryOutput(expectedBytes:number,signal?:AbortSignal) {
	signal?.throwIfAborted();
	if(expectedBytes<=10*1024*1024) return;
	if(typeof navigator==="undefined" || !navigator.locks || !navigator.storage?.getDirectory || !crypto.randomUUID) return;
	// The quota is an estimate, not a reservation. Avoid opening an output
	// that already exceeds it. Storage can still run out during a write.
	const estimate=await opening(navigator.storage.estimate?.().catch(()=>undefined) ?? Promise.resolve(undefined),signal);
	if(estimate?.quota!==undefined && estimate.usage!==undefined &&
		estimate.quota-estimate.usage<expectedBytes+(8<<20)) return;
	const dir=await opening(navigator.storage.getDirectory().then(root=>root.getDirectoryHandle(directory,{create:true})).catch(()=>undefined),signal);
	if(!dir) return;

	const name=crypto.randomUUID();
	let unlock!:()=>void;
	const done=new Promise<void>(resolve=>{unlock=resolve;});
	try {
		await opening(new Promise<void>((resolve,reject)=>{
			void navigator.locks.request(lock(name),()=>{resolve();return done;}).catch(reject);
		}),signal);
	} catch(error) {
		unlock(); // Also covers a lock granted after cancellation.
		signal?.throwIfAborted();
		if(error instanceof Stall) throw error;
		return;
	}
	let closed=false;
	const release=()=>{
		if(closed) return;
		closed=true;
		void timedIO(removeTemporary(dir,name),45000).then(unlock,unlock);
	};
	try {
		const pending=dir.getFileHandle(name,{create:true});
		let handle:FileSystemFileHandle;
		try {handle=await opening(pending,signal);}
		catch(error) {
			// removeEntry may initially observe NotFound before creation finishes.
			void pending.then(()=>removeTemporary(dir,name),()=>{});
			throw error;
		}
		if(!handle.createWritable){release();return;}
		const lease={owners:0,release};
		return {handle,release,retain:(blob:Blob)=>registerOwner(blob,lease)};
	} catch(error) {
		release();
		signal?.throwIfAborted();
		if(error instanceof Stall) throw error;
		return;
	}
}

export async function temporaryWriter(expectedBytes:number,signal?:AbortSignal) {
	const output=await temporaryOutput(expectedBytes,signal);
	if(!output) return;
	try {
		signal?.throwIfAborted();
		const pending=output.handle.createWritable();
		try {return {...output,writer:await opening(pending,signal)};}
		catch(error) {
			void pending.then(writer=>writer.abort()).catch(()=>{});
			throw error;
		}
	} catch(error) {
		output.release();
		signal?.throwIfAborted();
		if(error instanceof Stall) throw error;
		return;
	}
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
	// A network response cannot be replayed. Bound each wait, including EOF.
	const waitForIO=<T>(work:Promise<T>)=>timedIO(work,45000,signal,"接收 JSON 结果连续 45 秒无进度");
	let pending=new Uint8Array(0) as Uint8Array;
	const take=async(n:number,bytes=new Uint8Array(n))=>{
		for(let pos=0;pos<n;){
			signal.throwIfAborted();
			if(byob) {
				// Resolve on available bytes so slow transfers renew the idle timer.
				const part=await waitForIO(byob.read(bytes.subarray(pos,n)));
				if(part.done || !part.value.length) throw Error("JSON 结果不完整");
				bytes=new Uint8Array(part.value.buffer as ArrayBuffer,0,n);
				pos+=part.value.length;
				continue;
			}
			if(!pending.length) {
				const part=await waitForIO(reader!.read());
				if(part.done || !part.value.length) throw Error("JSON 结果不完整");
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
	const discard=(file:typeof output)=>{
		// A stuck abort must not keep the reader locked or delay cleanup.
		void file?.writer.abort().catch(()=>{});
		file?.release();
	};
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
		signal.throwIfAborted();
		const values=inline ? [] : await replay?.(header)??[];
		if(values.length!==patches.length) throw Error("JSON 补算结果不完整");
		signal.throwIfAborted();
		if(temporary) output=await temporaryWriter(size,signal);
		const writer=output?.writer;
		const parts:Blob[]=[];
		let expected=size,valid=true;
		if(inline) {
			const result=await inlineReplay(index,size,inline,signal,take,
				rows=>replay!({...header,patches:rows}),async bytes=>{
					if(writer) await waitForIO(writer.write(bytes));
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
				if(writer) await waitForIO(writer.write(bytes));
				else parts.push(new Blob([bytes]));
				left-=bytes.length;
				buffer=bytes;
			}
		}
		signal.throwIfAborted();
		if(pending.length || !(await waitForIO(byob ? byob.read(new Uint8Array(1)) : reader!.read())).done) throw Error("JSON 结果长度不匹配");
		if(writer) await waitForIO(writer.close());
		signal.throwIfAborted();
		let blob=output ? await waitForIO(output.handle.getFile()) : new Blob(parts,{type:"application/json"});
		if(blob.size!==expected) throw Error("JSON 结果不完整");
		if(patches.length) {
			// Slice by original offsets before applying byte and line deltas.
			const pieces:BlobPart[]=[];
			let last=0;
			for(const [i,[at]] of patches.entries()) {
				signal.throwIfAborted();
				if(await waitForIO(blob.slice(at,at+4).text())!=="null") throw Error("JSON 补算占位不匹配");
				pieces.push(blob.slice(last,at),values[i]);
				last=at+4;
			}
			pieces.push(blob.slice(last));
			blob=new Blob(pieces,{type:"application/json"});
		}
		signal.throwIfAborted();
		if(valid && (!patches.length || rebase(index,patches,values))) pipelineIndex.set(blob,index);
		output?.retain(blob);
		return blob;
	} catch(error) {
		void active.cancel().catch(()=>{});
		discard(output);
		signal.throwIfAborted();
		throw error;
	} finally {active.releaseLock();}
}
