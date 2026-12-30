import {decodeIndex} from "./jsonIndexWords.ts";
import {parse,stringify} from "lossless-json";
import type {NativeIndex,PipelineSpec} from "./jsonPipeline.ts";
import {pipelineScript} from "./jsonPipelineScript.ts";

type Sink = (chunk:Blob) => Promise<void>;
type Execute = (code:string,input:string) => Promise<string>;
type IndexExports = {
	memory:WebAssembly.Memory;
	input(size:number):number;
	run(step:number):number;
	output(kind:number):number;
	transform_compile(object:number):number;
	transform_batch(count:number,length:number):number;
};
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8",{fatal:true});
const maxMember = 8 << 20;

// Give each stage fresh originals, even when a filter mutates its argument.
// Only passing rows may execute sort code (a rejected row may lack its field).
function originalScripts(spec:PipelineSpec, object:boolean, length:number, execute:Execute) {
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

export async function processJson(instance:WebAssembly.Instance | NativeIndex, source:Blob, spec:PipelineSpec, execute:Execute, module?:WebAssembly.Instance, sink?:Sink) {
	if (source.size > 0xffffffff) throw Error("JSON 索引只支持小于 4 GiB 的文件");
	if ([spec.filter,spec.sort,spec.transform].some(code => code.length > 256 * 1024))
		throw Error("脚本最多 256K 字符");
	if ("spans" in instance) {
		const ids = decodeIndex(instance.ids);
		const offsets = decodeIndex(instance.spans);
		const length = offsets.length/3;
		if (!Number.isInteger(length) || ids.some(id => id >= length)) throw Error("无效的 JSON 成员索引");
		for (let i = 0; i < offsets.length; i += 3) {
			if (offsets[i] > offsets[i+1] || offsets[i+1] >= offsets[i+2] || offsets[i+2] > source.size ||
				(i && offsets[i] <= offsets[i-1])) throw Error("JSON 成员位置与原文不匹配");
		}
		const code = spec.transform ? pipelineScript(spec,instance.object,length,true) : "";
		return assemble(source,ids,offsets,instance.object,code,execute,projection(module,spec,instance.object),sink);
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

	run(0,encoder.encode(JSON.stringify(spec)));
	// Static conditions independent of length can finish in the validation
	// pass. Otherwise replay the stream with the final count and sandbox.
	let fallback:ReturnType<typeof originalScripts> | undefined;
	if(source.size<=128*1024) {
		const n=run(6,new Uint8Array(await source.arrayBuffer()));
		if(n) {
			const input=decoder.decode(new Uint8Array(memory.buffer,output(3),n));
			run(4,encoder.encode(await originalScripts(spec,!!output(5),output(4),execute)(input)));
		}
		run(5);
	} else for (const step of [1,3]) {
		const reader = source.stream().getReader();
		try {
			while (true) {
				const {done,value} = await reader.read();
				if (done) break;
				for (let pos = 0; pos < value.length; pos += 131072) {
					const n = run(step,value.subarray(pos,pos+131072));
					if (!n) continue;
					fallback ??= originalScripts(spec,!!output(5),output(4),execute);
					const input = decoder.decode(new Uint8Array(memory.buffer,output(3),n));
					run(4,encoder.encode(await fallback(input)));
				}
			}
		} finally {
			reader.releaseLock();
		}
		if (step === 1 && !run(2)) continue;
		run(5);
		break;
	}

	// Only hold views after the final call that can grow WASM memory.
	const object = !!output(5);
	const length = output(4);
	const ids = new Uint32Array(memory.buffer,output(1),output(2));
	const offsets = new Uint32Array(memory.buffer,output(7),length*3);
	const code = spec.transform ? pipelineScript(spec,object,length,true) : "";
	if (!code) return assemble(source,ids,offsets,object,code,execute,undefined,sink);
	// Compiling or running a transform may grow and detach the WASM buffer.
	return assemble(source,ids.slice(),offsets.slice(),object,code,execute,projection(instance,spec,object),sink);
}

// Reuse one input buffer across the many scattered reads of a sorted file.
// File-backed Blob streams in older browsers may not support BYOB.
class GatherBuffers {
	starts = new Uint32Array(0);
	order = new Uint32Array(0);
	bytes = new Uint8Array(0);
	private input = new ArrayBuffer(0);
	private byob = true;

	async read(slice:Blob) {
		if (!this.byob || slice.size < 128*1024) return new Uint8Array(await slice.arrayBuffer());
		let reader:ReadableStreamBYOBReader;
		try {
			reader = slice.stream().getReader({mode:"byob"});
		} catch (error) {
			if (!(error instanceof TypeError)) throw error;
			this.byob = false;
			return new Uint8Array(await slice.arrayBuffer());
		}
		try {
			if (this.input.byteLength < slice.size) this.input = new ArrayBuffer(Math.max(4<<20,slice.size));
			let offset = 0;
			while (offset < slice.size) {
				const {value,done} = await reader.read(new Uint8Array(this.input,offset,slice.size-offset));
				if (done || !value.byteLength) throw Error("源文件读取不完整");
				// BYOB transfers ownership on each read, detaching the prior view.
				this.input = value.buffer;
				offset += value.byteLength;
			}
			return new Uint8Array(this.input,0,slice.size);
		} finally {
			reader.releaseLock();
		}
	}
}

// Read in source order, scatter into a bounded output window. A Blob.slice
// per row would create hundreds of thousands of browser file operations.
async function gather(source:Blob, rows:Uint32Array, spans:Uint32Array, size:number, scratch:GatherBuffers) {
	if (scratch.starts.length < rows.length) {
		const capacity = Math.min(262144, Math.max(rows.length,scratch.starts.length*2));
		scratch.starts = new Uint32Array(capacity);
		scratch.order = new Uint32Array(capacity);
	}
	const starts = scratch.starts.subarray(0,rows.length);
	const order = scratch.order.subarray(0,rows.length);
	let cursor = 0, sorted = true;
	for (let i = 0; i < rows.length; i++) {
		const at = rows[i]*3;
		starts[i] = cursor;
		cursor += spans[at+2]-spans[at]+1;
		order[i] = i;
		if (i && rows[i] < rows[i-1]) sorted = false;
	}
	if (!sorted) order.sort((a,b) => rows[a]-rows[b]);
	const required = size+rows.length;
	if (scratch.bytes.length < required) {
		scratch.bytes = new Uint8Array(required < (1<<20) ? required : Math.ceil(required/(1<<20))*(1<<20));
	}
	const bytes = scratch.bytes.subarray(0,required);
	for (let first = 0; first < order.length;) {
		const low = spans[rows[order[first]]*3];
		let end = first+1;
		while (end < order.length && spans[rows[order[end]]*3+2]-low <= 4*1024*1024) end++;
		const high = spans[rows[order[end-1]]*3+2];
		const input = await scratch.read(source.slice(low,high));
		for (; first < end; first++) {
			const i = order[first], at = rows[i]*3;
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
	const config=encoder.encode(JSON.stringify({lang:spec.lang,transform:spec.transform}));
	const ptr=wasm.input(config.length);
	new Uint8Array(wasm.memory.buffer,ptr,config.length).set(config);
	if (!wasm.transform_compile(Number(object))) return;
	return (rows:Uint32Array,starts:Uint32Array,bytes:Uint8Array,length:number) => {
		const last=rows.length-1;
		const count=rows.length;
		const end=starts[count] ?? bytes.length;
		const size=end-starts[0]-count;
		const pos=wasm.input(count*8+size);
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

async function assemble(source:Blob, ids:Uint32Array, spans:Uint32Array, object:boolean, code:string, execute:Execute,
	project?:ReturnType<typeof projection>, sink?:Sink) {
	const scratch = new GatherBuffers();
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
	for (let first = 0; first < ids.length;) {
		// Projected values may exceed the sandbox limit. Keep them as slices
		// when possible, without constructing a giant intermediate string.
		const index = ids[first]*3;
		if (spans[index+2]-spans[index] > maxMember) {
			if (code) throw Error(`第 ${ids[first]+1} 项超过 8 MiB，无法执行转换`);
			await append(source.slice(spans[index],spans[index+2]));
			if (sink) await flush();
			first++;
			continue;
		}
		let size = 0, end = first;
		while (end < ids.length && end-first < 262144 && size < 24*1024*1024) {
			const at = ids[end]*3;
			const length = spans[at+2]-spans[at];
			if (length > maxMember) break;
			size += length;
			end++;
		}
		const rows = ids.subarray(first,end);
		const {bytes,starts} = await gather(source,rows,spans,size,scratch);
		first = end;
		if (!code) {
			await append(new Blob([bytes.subarray(0,bytes.length-1)]));
			if (sink) await flush();
			continue;
		}
		for (let i = 0; i < rows.length;) {
			const begin = i;
			while (i < rows.length && i-begin < 2048 && starts[i]-starts[begin] < 512*1024) i++;
			const projected=project?.(rows.subarray(begin,i),starts.subarray(begin,i+1),bytes,spans.length/3);
			if(projected instanceof Blob) {
				await append(projected);
				continue;
			}
			const batch:string[] = [], prefixes:string[] = [];
			const count=projected ? projected.holes.length/2 : i-begin;
			const position=(j:number)=>begin+(projected ? projected.holes[2*j] : j);
			for(let j=0;j<count;j++) {
				const pos=position(j), id=rows[pos], at=id*3, start=starts[pos];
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
	return new Blob(parts,{type:"application/json"});
}
