import type {PageIndex} from "./jsonPages.ts";

export const pipelineIndex=new WeakMap<Blob,PageIndex>();
const leases=new WeakMap<Blob,()=>void>();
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

export async function temporaryOutput() {
	if(typeof navigator==="undefined" || !navigator.locks || !navigator.storage?.getDirectory || !crypto.randomUUID) return;
	const dir=await navigator.storage.getDirectory().then(root=>root.getDirectoryHandle(directory,{create:true})).catch(()=>undefined);
	if(!dir) return;

	const name=crypto.randomUUID();
	let unlock!:()=>void;
	const done=new Promise<void>(resolve=>{unlock=resolve;});
	await new Promise<void>((resolve,reject)=>{
		void navigator.locks.request(lock(name),()=>{resolve();return done;}).catch(reject);
	});
	let closed=false;
	const release=()=>{
		if(closed) return;
		closed=true;
		void dir.removeEntry(name).catch(()=>{}).finally(unlock);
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

// Binary envelope: little-endian metadata length, UTF-8 page index, JSON bytes.
export async function receivePipeline(stream:ReadableStream<Uint8Array>, signal:AbortSignal, temporary:boolean) {
	const reader=stream.getReader();
	let pending=new Uint8Array(0) as Uint8Array;
	const take=async(n:number,bytes=new Uint8Array(n))=>{
		for(let pos=0;pos<n;){
			signal.throwIfAborted();
			if(!pending.length) {
				const part=await reader.read();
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
	let output:Awaited<ReturnType<typeof temporaryOutput>>;
	let writer:FileSystemWritableFileStream|undefined;
	try {
		const n=new DataView((await take(4)).buffer).getUint32(0,true);
		if(n>8*1024*1024) throw Error("JSON 索引过大");
		const {index,size}=JSON.parse(new TextDecoder().decode(await take(n))) as {index:PageIndex;size:number};
		if(!Number.isSafeInteger(size)||size<2||size>0xffffffff||!index?.ranges?.length ||
			index.ranges.some(([a,b],i)=>!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<0||b<a||b>size||(i>0 && a<index.ranges[i-1][1])))
			throw Error("JSON 结果索引无效");
		if(temporary && size>10*1024*1024) output=await temporaryOutput();
		if(output) writer=await output.handle.createWritable();
		const parts:Blob[]=[];
		// FileSystemWritableFileStream.write resolves after consuming the view.
		// Refill the same 2 MiB buffer for each write, including the short tail.
		const buffer=new Uint8Array(Math.min(size,2*1024*1024));
		for(let left=size;left>0;) {
			const n=Math.min(left,buffer.byteLength);
			const bytes=await take(n,buffer.subarray(0,n));
			if(writer) await writer.write(bytes);
			else parts.push(new Blob([bytes]));
			left-=bytes.length;
		}
		if(pending.length || !(await reader.read()).done) throw Error("JSON 结果长度不匹配");
		await writer?.close();
		signal.throwIfAborted();
		const blob=output ? await output.handle.getFile() : new Blob(parts,{type:"application/json"});
		if(blob.size!==size) throw Error("JSON 结果不完整");
		output?.retain(blob);
		pipelineIndex.set(blob,index);
		return blob;
	} catch(error) {
		await writer?.abort().catch(()=>{});
		output?.release();
		await reader.cancel().catch(()=>{});
		throw error;
	} finally {reader.releaseLock();}
}
