import {BlobWindowReader} from "./jsonPipelineReader.ts";
import {bucketSizes,OutputPages,type SortedSource,type OutputReader} from "./jsonSortedOutput.ts";
import {decodeIndex} from "./jsonIndexWords.ts";
import {parse,stringify} from "lossless-json";
import type {NativeIndex,PipelineSpec,PipelineStats} from "./jsonPipeline.ts";
import {pipelineScript} from "./jsonPipelineScript.ts";

// Node's file-backed Blob retains more temporary buffers for larger BYOB
// minimums. Chrome benefits from fewer calls. WASM still sees 128 KiB steps.
const runtime=globalThis as typeof globalThis & {process?:{versions?:{node?:string}}};
const scanWindow=runtime.process?.versions?.node ? 128<<10 : 512<<10;

type Sink = ((chunk:Blob) => Promise<void>) & {prepare?:(size:number)=>void;appendBytes?:(bytes:Uint8Array<ArrayBuffer>)=>void|Promise<void>;reset?:()=>Promise<void>;writeAt?:(offset:number,bytes:Uint8Array<ArrayBuffer>)=>void|Promise<void>};
type Execute = (code:string,input:string) => Promise<string>;
type IndexExports = {
	memory:WebAssembly.Memory;
	input(size:number):number;
	run(step:number):number;
	index_window(first:number,replay:number):number;
	output(kind:number):number;
	transform_compile(object:number):number;
	transform_batch(count:number,length:number):number;
};
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8",{fatal:true});
const maxMember = 8 << 20;

// Give each stage fresh originals, even when a filter mutates its argument.
// Only passing rows may execute sort code (a rejected row may lack its field).
export function originalScripts(spec:PipelineSpec, object:boolean, length:number, execute:Execute) {
	const filter = spec.filter && pipelineScript({...spec,sort:""},object,length,false);
	const sort = spec.sort && pipelineScript({...spec,filter:""},object,length,false);
	return async (input:string) => {
		if (!filter || !sort) return execute(filter || sort,input);
		const filtered = await execute(filter,input);
		const keep:boolean[] = JSON.parse(filtered).map(([ok]:[boolean]) => ok);
		if (keep.every(Boolean)) return execute(sort,input);
		if (!keep.some(Boolean)) return filtered;
		const rows = parse(input);
		if (!Array.isArray(rows) || rows.length !== keep.length) throw Error("过滤脚本返回的行数不匹配");
		const selected = rows.filter((_,i) => keep[i]);
		const keys = parse(await execute(sort,stringify(selected)!));
		if (!Array.isArray(keys) || keys.length !== selected.length) throw Error("排序脚本返回的行数不匹配");
		let index = 0;
		return stringify(keep.map(ok => ok ? keys[index++] : [false,null]))!;
	};
}

export async function processJson(instance:WebAssembly.Instance | NativeIndex, source:Blob, spec:PipelineSpec, execute:Execute, module?:WebAssembly.Instance, sink?:Sink,stats:Partial<PipelineStats>={},allowForward=true,publish?:SortedSource["publish"],progress?:(stage:string)=>void):Promise<Blob> {
	if (source.size > 0xffffffff) throw Error("JSON 索引只支持小于 4 GiB 的文件");
	if ([spec.filter,spec.sort,spec.transform].some(code => code.length > 256 * 1024))
		throw Error("脚本最多 256K 字符");
	if ("spans" in instance) {
		Object.assign(stats,instance.stats,{transformReplay:0});
		const ids = decodeIndex(instance.ids);
		stats.selected=ids.length;
		const offsets = decodeIndex(instance.spans);
		const length = offsets.length/3;
		if (!Number.isInteger(length) || ids.some(id => id >= length)) throw Error("无效的 JSON 成员索引");
		for (let i = 0; i < offsets.length; i += 3) {
			if (offsets[i] > offsets[i+1] || offsets[i+1] >= offsets[i+2] || offsets[i+2] > source.size ||
				(i && offsets[i] <= offsets[i-1])) throw Error("JSON 成员位置与原文不匹配");
		}
		const code = spec.transform ? pipelineScript(spec,instance.object,length,true) : "";
		return assemble(source,ids.length,length,first=>{
			let end=first, size=0;
			while(end<ids.length && end-first<65536 && size<24*1024*1024) {
				const at=ids[end]*3, bytes=offsets[at+2]-offsets[at];
				if(end>first && bytes>maxMember) break;
				size+=bytes;
				end++;
				if(bytes>maxMember) break;
			}
			const rows=ids.subarray(first,end);
			const spans=new Uint32Array(rows.length*3);
			for(let i=0;i<rows.length;i++) {
				const at=rows[i]*3;
				spans[i*3]=offsets[at];
				spans[i*3+1]=offsets[at+1];
				spans[i*3+2]=offsets[at+2];
			}
			return ()=>({rows,spans});
		},instance.object,!!spec.sort,code,execute,projection(module,spec,instance.object),sink,stats,{native:offsets,wasm:module?.exports as OutputReader|undefined,publish},progress);
	}
	const wasm = instance.exports as unknown as IndexExports;
	const {memory,output} = wasm;
	function run(step:number, bytes?:Uint8Array) {
		if (bytes) {
			const ptr = wasm.input(bytes.length);
			new Uint8Array(memory.buffer,ptr,bytes.length).set(bytes);
		}
		const n = wasm.run(step);
		if (n < 0) throw Error(decoder.decode(new Uint8Array(memory.buffer,output(0),-n)));
		return n;
	}

	// A view remains valid only until a WASM call grows linear memory.
	function windowAt(first:number,replay=0) {
		const n=wasm.index_window(first,replay);
		if(!n) throw Error("无效的 JSON 成员索引");
		const ids=output(1), offsets=output(7);
		return ()=>({
			rows:new Uint32Array(memory.buffer,ids,n),
			spans:new Uint32Array(memory.buffer,offsets,n*3),
		});
	}
	const selectionStart=performance.now();
	async function retryIndexed(){
		const spent=performance.now()-selectionStart;
		const result=await processJson(instance,source,spec,execute,module,sink,stats,false,publish,progress);
		stats.selectionMs=(stats.selectionMs??0)+spent;
		return result;
	}
	run(0,encoder.encode(JSON.stringify({...spec,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone})));
	// Only a private, rewindable file can receive a partial result before
	// validation finishes. Bound speculative buffering for other consumers.
	let direct=allowForward && !spec.sort && source.size>128*1024 && !!run(8);
	let staged:BlobPart[]=[];
	let buffered=0,totalBytes=0,wrote=false;
	let pool:Uint8Array<ArrayBuffer>|undefined,used=0;
	function seal() {
		if(pool && used) staged.push(new Blob([pool.subarray(0,used)]));
		used=0;
	}
	async function discard() {
		staged=[];
		pool=undefined;
		direct=false;
		if(wrote) await sink!.reset!();
	}
	// Static conditions independent of length can finish in the validation
	// pass. Otherwise replay the stream with the final count and sandbox.
	let fallback:ReturnType<typeof originalScripts> | undefined;
	if(source.size<=128*1024) {
		const n=run(6,await new BlobWindowReader(source,stats,progress).read(0,source.size));
		if(n) {
			const input=decoder.decode(new Uint8Array(memory.buffer,output(3),n));
			run(4,encoder.encode(await originalScripts(spec,!!output(5),output(4),execute)(input)));
		}
		run(5);
	} else for (const step of [1,3]) {
		const reader=new BlobWindowReader(source,stats,progress,"scan");
		try {
			for(let at=0;at<source.size;at+=scanWindow) {
				const value=await reader.read(at,Math.min(source.size,at+scanWindow));
				for (let pos = 0; pos < value.length; pos += 131072) {
					const n = run(step,value.subarray(pos,pos+131072));
					if (direct) {
						const size=output(20);
						totalBytes+=size;
						if(!output(19) || (!sink?.reset && sink && totalBytes>8<<20)) {
							run(9);
							await discard();
							if(output(21)) {
								reader.close();
								return retryIndexed();
							}
						} else if(size) {
							if(totalBytes>=0xffffffff) throw Error("JSON 结果必须小于 4 GiB");
							pool??=new Uint8Array(256<<10);
							if(used+size>pool.length) seal();
							const bytes=new Uint8Array(memory.buffer,output(8),size);
							if(size>pool.length) staged.push(new Blob([bytes]));
							else {pool.set(bytes,used);used+=size;}
							buffered+=size;
							if(sink?.reset && buffered>=1<<20) {
								seal();
								await sink(new Blob(staged));
								wrote=true;
								staged=[];
								buffered=0;
							}
						}
					}
					if (!n) continue;
					fallback ??= originalScripts(spec,!!output(5),output(4),execute);
					const input = decoder.decode(new Uint8Array(memory.buffer,output(3),n));
					run(4,encoder.encode(await fallback(input)));
				}
			}
		} finally {
			reader.close();
		}
		if (step === 1) {
			if (!run(2)) continue;
			if(direct && output(19)) {
				seal();
				const selected=output(22);
				staged.push(selected?"]":"[]");
				const result=new Blob(staged,{type:"application/json"});
				if(sink) await sink(result);
				Object.assign(stats,{direct:true,fused:true,total:output(4),selected,replayed:0,replayKept:0,transformReplay:0,
					selectionMs:performance.now()-selectionStart,projectionMs:0,sortMs:0,cacheHits:output(23),cacheLookups:output(24),compiled:!!output(25)});
				return sink?new Blob():result;
			}
			if(direct){
				await discard();
				if(output(21)) return retryIndexed();
			}
			const count=output(14);
			if(count) {
				// The final length is now known. Re-read only the missing
				// members, retaining the prefix and exact numeric literals.
				const object=!!output(5), length=output(4);
				const replay=originalScripts(spec,object,length,execute);
				const scratch=new GatherBuffers(new BlobWindowReader(source,stats,progress));
				while(output(14)) {
					const {rows,spans}=windowAt(0,1)();
					let size=0;
					for(let j=0;j<rows.length;j++){
						const n=spans[j*3+2]-spans[j*3];
						if(n>maxMember) throw Error(`第 ${rows[j]+1} 项超过 8 MiB，无法补算`);
						size+=n;
					}
					const {bytes,starts}=await gather(rows,spans,size,scratch);
					const batch=[];
					for(let j=0;j<rows.length;j++) {
						const id=rows[j],at=j*3,start=starts[j];
						const value=start+spans[at+1]-spans[at];
						const prefix=object ? decoder.decode(bytes.subarray(start,value)) : "";
						const key=object ? prefix.slice(0,prefix.lastIndexOf(":")) : "null";
						batch.push(`[${id},${key},${decoder.decode(bytes.subarray(value,start+spans[at+2]-spans[at]))}]`);
					}
					const answer=encoder.encode(await replay("["+batch.join(",")+"]"));
					const packet=new Uint8Array(answer.length+4);
					new DataView(packet.buffer).setUint32(0,batch.length,true);
					packet.set(answer,4);
					run(7,packet);
				}
			}
		}
		progress?.("排序");
		const sortStart=performance.now();
		run(5);
		stats.sortMs=performance.now()-sortStart;
		break;
	}

	stats.selectionMs=performance.now()-selectionStart;
	stats.fused=!!output(18);
	const projectionStart=performance.now();
	// Decode only the next output window, including for partial replay.
	const object = !!output(5);
	const length = output(4);
	const selected=output(2);
	Object.assign(stats,{total:length,selected,replayed:output(6),replayKept:output(11),transformReplay:0});
	const code = spec.transform ? pipelineScript(spec,object,length,true) : "";
	const result=await assemble(source,selected,length,windowAt,object,!!spec.sort,code,execute,projection(instance,spec,object),sink,stats,{wasm:instance.exports as OutputReader,publish},progress);
	stats.projectionMs=performance.now()-projectionStart;
	if(code) Object.assign(stats,{cacheHits:output(15),cacheLookups:output(16),compiled:!!output(17)});
	return result;
}

// Reuse one input buffer across the many scattered reads of a sorted file.
// File-backed Blob streams in older browsers may not support BYOB.
class GatherBuffers {
	starts = new Uint32Array(0);
	order = new Uint32Array(0);
	bytes = new Uint8Array(0);
	readonly reader:BlobWindowReader;
	constructor(reader:BlobWindowReader) {this.reader=reader;}
	private aux=new Uint32Array(0);
	private counts=new Uint32Array(0);

	// Gather uses original row numbers (<= 2M for WASM). Sort the order
	// array in two stable passes for large, highly disordered windows.
	arrange(rows:Uint32Array,order:Uint32Array,max:number) {
		if(rows.length<2048 || max>=1<<22) {
			order.sort((a,b)=>rows[a]-rows[b]);
			return;
		}
		if(this.aux.length<order.length) this.aux=new Uint32Array(order.length);
		if(!this.counts.length) this.counts=new Uint32Array(2048);
		const counts=this.counts;
		for(const shift of [0,11]) {
			counts.fill(0);
			const input=shift ? this.aux : order, out=shift ? order : this.aux;
			for(let i=0;i<order.length;i++) counts[(rows[input[i]]>>>shift)&2047]++;
			let offset=0;
			for(let i=0;i<counts.length;i++) {
				const size=counts[i];
				counts[i]=offset;
				offset+=size;
			}
			for(let i=0;i<order.length;i++) {
				const id=input[i];
				out[counts[(rows[id]>>>shift)&2047]++]=id;
			}
		}
	}

}

// Read in source order, scatter into a bounded output window. A Blob.slice
// per row would create hundreds of thousands of browser file operations.
async function gather(rows:Uint32Array, spans:Uint32Array, size:number, scratch:GatherBuffers) {
	if (scratch.starts.length < rows.length) {
		const capacity = Math.min(262144, Math.max(rows.length,scratch.starts.length*2));
		scratch.starts = new Uint32Array(capacity);
		scratch.order = new Uint32Array(capacity);
	}
	const starts = scratch.starts.subarray(0,rows.length);
	const order = scratch.order.subarray(0,rows.length);
	let cursor = 0, sorted = true, reversed=true, max=0;
	for (let i = 0; i < rows.length; i++) {
		const at = i*3;
		starts[i] = cursor;
		cursor += spans[at+2]-spans[at]+1;
		order[i] = i;
		max=Math.max(max,rows[i]);
		if (i && rows[i] < rows[i-1]) sorted = false;
		if (i && rows[i] >= rows[i-1]) reversed = false;
	}
	if (reversed) order.reverse();
	else if (!sorted) scratch.arrange(rows,order,max);
	const required = size+rows.length;
	if (scratch.bytes.length < required) {
		scratch.bytes = new Uint8Array(required < (1<<20) ? required : Math.ceil(required/(1<<20))*(1<<20));
	}
	const bytes = scratch.bytes.subarray(0,required);
	for (let first = 0; first < order.length;) {
		const low = spans[order[first]*3];
		let end = first+1;
		while (end < order.length && spans[order[end]*3+2]-low <= 4*1024*1024) end++;
		const high = spans[order[end-1]*3+2];
		const input = await scratch.reader.read(low,high);
		// Consecutive compact members have exactly one comma between spans.
		// Copy the complete run once, including its interior separators.
		if(sorted && high-low===starts[end-1]-starts[first]+spans[(end-1)*3+2]-spans[(end-1)*3]) {
			bytes.set(input,starts[first]);
			bytes[starts[first]+input.length]=44;
			first=end;
			continue;
		}
		for (; first < end; first++) {
			const i = order[first], at = i*3;
			const src = input.subarray(spans[at]-low,spans[at+2]-low);
			bytes.set(src,starts[i]);
			bytes[starts[i]+src.length] = 44; // comma
		}
	}
	return {starts,bytes};
}

function projection(module:WebAssembly.Instance|undefined,spec:PipelineSpec,object:boolean) {
	if (!module || !spec.transform || spec.transform.length>4096) return;
	const wasm=module.exports as unknown as IndexExports;
	const config=encoder.encode(JSON.stringify({lang:spec.lang,transform:spec.transform,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}));
	const ptr=wasm.input(config.length);
	new Uint8Array(wasm.memory.buffer,ptr,config.length).set(config);
	if (!wasm.transform_compile(Number(object))) return;
	return (rows:Uint32Array,starts:Uint32Array,bytes:Uint8Array,length:number) => {
		const last=rows.length-1;
		const count=rows.length;
		const end=starts[count] ?? bytes.length;
		const size=end-starts[0]-count;
		// input() can grow memory before the header has consumed the row IDs.
		const offset=rows.byteOffset;
		const pos=wasm.input(count*8+size);
		if(!rows.byteLength) rows=new Uint32Array(wasm.memory.buffer,offset,count);
		const header=new DataView(wasm.memory.buffer,pos,count*8);
		const data=new Uint8Array(wasm.memory.buffer,pos+count*8,size);
		let cursor=0;
		for(let i=0;i<=last;i++) {
			const start=starts[i],stop=(starts[i+1] ?? end)-1;
			header.setUint32(i*8,rows[i],true);
			header.setUint32(i*8+4,stop-start,true);
			data.set(bytes.subarray(start,stop),cursor);
			cursor+=stop-start;
		}
		const n=wasm.transform_batch(count,length);
		if(!n) return;
		const body=new Uint8Array(wasm.memory.buffer,wasm.output(8),n);
		const missing=wasm.output(9);
		if(!missing) return new Blob([body]);
		// Each hole is (batch index, byte offset). No WASM calls may grow
		// memory until this batch has been joined with its sandbox results.
		return {body,holes:new Uint32Array(wasm.memory.buffer,wasm.output(10),2*missing)};
	};
}

type WindowAt = (first:number)=>()=>{rows:Uint32Array,spans:Uint32Array};

// Stable sorting on repeated keys leaves long runs of increasing source ids.
// Each run has a known byte range in the result. Append to those ranges in
// source order, with a single bounded pool and no extra temporary file.
function pageBuilder(plan:SortedSource,object:boolean) {
	return plan.publish && plan.wasm?.line_batch ?
		new OutputPages(plan.wasm,object,!!plan.native) : undefined;
}

async function scatter(source:Blob, count:number, length:number, windowAt:WindowAt,
	object:boolean, write:NonNullable<Sink["writeAt"]>, plan:SortedSource, stats:Partial<PipelineStats>,prepare?:Sink["prepare"],progress?:(stage:string)=>void) {
	const {wasm,native}=plan;
	if(!native && !wasm?.source_window) return false;
	if(count<4096 || length>4_000_000 || count*8<length || source.size<(4<<20)) return false;
	let runOf:Uint8Array|Uint16Array=new Uint8Array(length);
	const offsets:number[]=[];
	const pages=pageBuilder(plan,object);
	let total=0, previous=-1;
	for(let first=0;first<count;) {
		const {rows,spans}=windowAt(first)();
		for(let i=0;i<rows.length;i++) {
			const id=rows[i], size=spans[3*i+2]-spans[3*i];
			if(id>=length || runOf[id] || size<=0 || size>maxMember) return false;
			if(previous<0 || id<previous) {
				if(offsets.length>=2048) return false;
				if(offsets.length===255) runOf=new Uint16Array(runOf);
				offsets.push(total);
			}
			previous=id;
			runOf[id]=offsets.length;
			total+=size+1;
			pages?.add(size,id);
		}
		first+=rows.length;
	}
	if(total<source.size/8) return false;
	if(total+1>0xffffffff) throw Error("JSON 结果必须小于 4 GiB");
	pages?.seal();
	// Commit only once every reason to fall back has been checked. No
	// subsequent call can request the discarded permutation.
	if(!native && wasm!.run(10)<0) throw Error("无效的 JSON 排序状态");
	prepare?.(total+1);
	const buffers=bucketSizes(offsets,total+1).map(n=>new Uint8Array(n));
	const used=new Uint32Array(offsets.length);
	// Synchronous OPFS writes consume the view immediately. Async sinks
	// must settle before we can reuse that bucket.
	function flush(run:number) {
		const pendingWrite=write(offsets[run],buffers[run].subarray(0,used[run]));
		offsets[run]+=used[run];
		used[run]=0;
		return pendingWrite;
	}
	const reader=new BlobWindowReader(source,stats,progress,total>=source.size/2?"dense":"sparse");
	const pending=pages?.needsLines ? new Uint32Array(8192*3) : undefined;
	const saved=!native && pending ? new Uint32Array(8192*3) : undefined;
	try {
		for(let base=0;base<length;) {
			const n=native ? Math.min(8192,length-base) : wasm!.source_window(base);
			if(!n || n>8192 || base+n>length) throw Error("无效的 JSON 原文窗口");
			// line_batch can grow WASM memory. Keep only the current window
			// across that call, never an expanded copy of the complete index.
			let spans=native ? native.subarray(base*3,(base+n)*3) :
				new Uint32Array(wasm!.memory.buffer,wasm!.output(7),n*3);
			if(saved) {saved.set(spans);spans=saved;}
			for(let first=0;first<n;) {
				if(!runOf[base+first]) {first++;continue;}
				const low=spans[first*3];
				let end=first+1, high=spans[first*3+2];
				while(end<n) {
					if(runOf[base+end]) {
						const next=spans[end*3+2];
						if(next-low>(1<<20)) break;
						high=next;
					}
					end++;
				}
				const input=await reader.read(low,high);
				let items=0;
				for(;first<end;first++) {
					const run=runOf[base+first]-1;
					if(run<0) continue;
					const buffer=buffers[run], capacity=buffer.length;
					const at=offsets[run]+used[run];
					buffer[used[run]++]=at===0 ? (object?123:91) : 44;
					let pos=spans[first*3]-low;
					const stop=spans[first*3+2]-low;
					if(pending) {
						pending[items*3]=pos;
						pending[items*3+1]=stop-pos;
						pending[items*3+2]=at+1;
						items++;
					}
					while(pos<stop) {
						const take=Math.min(stop-pos,capacity-used[run]);
						buffer.set(input.subarray(pos,pos+take),used[run]);
						pos+=take;
						used[run]+=take;
						if(used[run]===capacity) {
							const pendingWrite=flush(run);
							if(pendingWrite) await pendingWrite;
						}
					}
				}
				if(pending) pages!.measure(input,pending,items);
			}
			base+=n;
		}
	} finally {reader.close();}
	const last=offsets.length-1;
	buffers[last][used[last]++]=object?125:93;
	for(let i=0;i<offsets.length;i++) if(used[i]) {
		const pendingWrite=flush(i);
		if(pendingWrite) await pendingWrite;
	}
	pages?.finish(count,plan.publish);
	return true;
}

async function assemble(source:Blob, countRows:number, length:number,
	windowAt:WindowAt, object:boolean, sorted:boolean, code:string, execute:Execute,
	project?:ReturnType<typeof projection>, sink?:Sink,stats:Partial<PipelineStats>={},plan:SortedSource={},progress?:(stage:string)=>void) {
	progress?.("生成结果");
	if (sorted && !code && (!sink || sink.writeAt)) {
		// With no file available, retain only the result chunks. Blob copies
		// the view before its bucket is reused. Sequential sinks still gather.
		const chunks:{offset:number;blob:Blob}[]=[];
		const write:NonNullable<Sink["writeAt"]>=sink?.writeAt ?? ((offset,bytes)=>{
			chunks.push({offset,blob:new Blob([bytes])});
		});
		if(await scatter(source,countRows,length,windowAt,object,write,plan,stats,sink?.prepare,progress)) {
			if(sink) return new Blob();
			chunks.sort((a,b)=>a.offset-b.offset);
			return new Blob(chunks.map(c=>c.blob),{type:"application/json"});
		}
	}
	// High-cardinality and sparse selections still gather in final order.
	// Precompute cuts from compressed spans, without re-reading output bytes.
	const fallback=sorted && !code ? pageBuilder(plan,object) : undefined;
	if(fallback) {
		for(let first=0;first<countRows;) {
			const {rows,spans}=windowAt(first)();
			for(let i=0;i<rows.length;i++) fallback.add(spans[3*i+2]-spans[3*i],rows[i]);
			first+=rows.length;
		}
		fallback.seal();
	}
	const pending=fallback?.needsLines ? new Uint32Array(8192*3) : undefined;
	const scratch = new GatherBuffers(new BlobWindowReader(source,stats,progress));
	const parts:BlobPart[] = [object ? "{" : "["];
	let total = 2, flushed = 2, emitted = false;
	async function flush() {
		if (sink && parts.length) {
			await sink(new Blob(parts));
			parts.length = 0;
			flushed = total;
		}
	}
	async function append(part:Blob) {
		total += part.size + Number(emitted);
		if (total > 0xffffffff) throw Error("JSON 结果必须小于 4 GiB");
		if (emitted) parts.push(",");
		parts.push(part);
		emitted = true;
		if (sink && total-flushed >= 4*1024*1024) await flush();
	}
	for (let first = 0; first < countRows;) {
		const view=windowAt(first);
		let {rows,spans}=view();
		first+=rows.length;
		if (spans[2]-spans[0] > maxMember) {
			if (code) throw Error(`第 ${rows[0]+1} 项超过 8 MiB，无法执行转换`);
			await append(source.slice(spans[0],spans[2]));
			if (sink) await flush();
			continue;
		}
		let size=0;
		for(let j=0;j<spans.length;j+=3) size+=spans[j+2]-spans[j];
		const {bytes,starts} = await gather(rows,spans,size,scratch);
		if (!code) {
			if(pending && fallback?.needsLines) {
				const origin=emitted ? total : 1;
				for(let i=0;i<starts.length;) {
					let n=0;
					for(;i<starts.length && n<8192;i++,n++) {
						pending[3*n]=starts[i];
						pending[3*n+1]=(starts[i+1]??bytes.length)-starts[i]-1;
						pending[3*n+2]=origin+starts[i];
					}
					fallback.measure(bytes,pending,n);
				}
			}
			if(sink?.appendBytes) {
				total+=bytes.length-1+Number(emitted);
				if(total>0xffffffff) throw Error("JSON 结果必须小于 4 GiB");
				if(emitted) parts.push(",");
				await flush();
				await sink.appendBytes(bytes.subarray(0,bytes.length-1));
				emitted=true;
				continue;
			}
			await append(new Blob([bytes.subarray(0,bytes.length-1)]));
			if (sink) await flush();
			continue;
		}
		for (let i = 0; i < rows.length;) {
			const begin = i;
			while (i < rows.length && i-begin < 2048 && starts[i]-starts[begin] < 512*1024) i++;
			const projected=project?.(rows.subarray(begin,i),starts.subarray(begin,i+1),bytes,length);
			if(!rows.byteLength) ({rows,spans}=view());
			if(projected instanceof Blob) {
				await append(projected);
				continue;
			}
			const batch:string[] = [], prefixes:string[] = [];
			const count=projected ? projected.holes.length/2 : i-begin;
			stats.transformReplay=(stats.transformReplay??0)+count;
			const position=(j:number)=>begin+(projected ? projected.holes[2*j] : j);
			for(let j=0;j<count;j++) {
				const pos=position(j), id=rows[pos], at=pos*3, start=starts[pos];
				const value = start + spans[at+1]-spans[at];
				const stop = start + spans[at+2]-spans[at];
				const prefix = decoder.decode(bytes.subarray(start,value));
				const key = object ? prefix.slice(0,prefix.lastIndexOf(":")) : "null";
				prefixes.push(prefix);
				batch.push(`[${id},${key},${decoder.decode(bytes.subarray(value,stop))}]`);
			}
			const result = parse(await execute(code,"["+batch.join(",")+"]"));
			if (!Array.isArray(result) || result.length !== batch.length) throw Error("转换脚本返回的行数不匹配");
			for (let j = 0; j < batch.length; j++) {
				const literal = stringify(result[j]);
				if (literal === undefined) throw Error("转换脚本需要返回 JSON 值");
				if (literal.length > maxMember/3 && encoder.encode(literal).length > maxMember)
					throw Error(`第 ${rows[position(j)]+1} 项的转换结果超过 8 MiB`);
				batch[j] = prefixes[j] + literal;
			}
			if(!projected) {
				await append(new Blob([batch.join(",")]));
				continue;
			}
			// Separators are already present, including adjacent missing values.
			const pieces:BlobPart[]=[];
			let from=0;
			for(let j=0;j<count;j++) {
				const offset=projected.holes[2*j+1];
				pieces.push(projected.body.subarray(from,offset),batch[j]);
				from=offset;
			}
			pieces.push(projected.body.subarray(from));
			await append(new Blob(pieces));
		}
		if (sink) await flush();
	}
	parts.push(object ? "}" : "]");
	if (sink) await flush();
	fallback?.finish(countRows,plan.publish);
	return new Blob(parts,{type:"application/json"});
}
