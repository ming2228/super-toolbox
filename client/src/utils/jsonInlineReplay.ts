import {measureMembers} from "./jsonMetrics.ts";
import type {PageIndex} from "./jsonPages.ts";

const MiB=1<<20;

// Each descriptor locates [sourceIndex,key,originalValue] in sorted output.
// Read a bounded window ending between tuples and emit its final bytes before
// requesting the next window. No per-row Blob slices or document-wide strings.
export async function inlineReplay(
	index:PageIndex,size:number,count:number,signal:AbortSignal,
	take:(n:number)=>Promise<Uint8Array<ArrayBuffer>>,
	replay:(rows:[number,string][])=>Promise<string[]>,
	write:(chunk:Uint8Array<ArrayBuffer>)=>Promise<void>
) {
	const descriptors=await take(count*8);
	const table=new DataView(descriptors.buffer,descriptors.byteOffset,descriptors.length);
	const at=(i:number)=>table.getUint32(i*8,true);
	const length=(i:number)=>table.getUint32(i*8+4,true);
	for(let i=0,prev=0;i<count;i++) {
		const end=at(i)+length(i);
		if(at(i)<=prev || length(i)<7 || length(i)>MiB || end>=size) throw Error("JSON 补算位置无效");
		prev=end;
	}
	const decoder=new TextDecoder("utf8",{fatal:true});
	const encoder=new TextEncoder();
	let next=0,page=0,delta=0,pageDelta=0;
	let valid=index.array||index.object;
	const finishPage=()=>{
		const [a,b]=index.ranges[page];
		if(b+delta-a-pageDelta>MiB) valid=false;
		index.ranges[page++]=[a+pageDelta,b+delta];
		pageDelta=delta;
	};
	for(let base=0;base<size;) {
		const first=next;
		let end=Math.min(size,base+2*MiB);
		let budget=0;
		while(next<count && at(next)<end) {
			budget+=length(next);
			if(at(next)+length(next)>end || budget>MiB || next-first===1024) {
				end=at(next);
				break;
			}
			next++;
		}
		const bytes=await take(end-base);
		if(first===next) {
			if(end+delta>0xffffffff) throw Error("JSON 结果必须小于 4 GiB");
			await write(bytes);
			base=end;
			continue;
		}
		const rows:[number,string][]=[];
		for(let i=first;i<next;i++) {
			const start=at(i)-base;
			if(bytes[start]!==91 || bytes[start+length(i)-1]!==93) throw Error("JSON 补算占位不匹配");
			rows.push([at(i),decoder.decode(bytes.subarray(start,start+length(i)))]);
		}
		const values=await replay(rows);
		signal.throwIfAborted();
		if(values.length!==rows.length) throw Error("JSON 补算结果不完整");
		const encoded=values.map(raw=>encoder.encode(raw));
		const n=encoded.reduce((total,v,i)=>total+v.length-length(first+i),bytes.length);
		const out=new Uint8Array(n);
		let from=0,pos=0;
		for(let i=first;i<next;i++) {
			const offset=at(i);
			const start=offset-base;
			const value=encoded[i-first];
			out.set(bytes.subarray(from,start),pos);
			pos+=start-from;
			out.set(value,pos);
			pos+=value.length;
			from=start+length(i);
			while(valid && page<index.ranges.length && offset>=index.ranges[page][1]) finishPage();
			if(valid) {
				const range=index.ranges[page];
				if(!range || offset<range[0] || offset+length(i)>range[1]) valid=false;
				else if(index.metrics) index.metrics[page][1]+=measureMembers(values[i-first])[1]-1;
			}
			delta+=value.length-length(i);
		}
		if(end+delta>0xffffffff) throw Error("JSON 结果必须小于 4 GiB");
		out.set(bytes.subarray(from),pos);
		await write(out);
		base=end;
	}
	while(valid && page<index.ranges.length) finishPage();
	return {size:size+delta,valid};
}
