import type {NativeIndex} from "./jsonPipeline.ts";
import {decodeIndex} from "./jsonIndexWords.ts";

// Structured pages split only at member boundaries. Native offsets include the
// preceding pages, so anchor to the first non-whitespace byte on each page.
export async function sparsePreview(index:NativeIndex,metrics:[number,number][],
	read:(page:number)=>Promise<string>,signal:AbortSignal) {
	if(index.ids.length>16384) return;
	const ids=decodeIndex(index.ids);
	const open=index.object?"{":"[", close=index.object?"}":"]";
	if(!ids.length) return new Blob([open,close]);
	const spans=decodeIndex(index.spans);
	const starts=[0];
	for(const [count] of metrics) starts.push(starts[starts.length-1]+count);
	if(starts.at(-1)!*3!==spans.length) return;
	const pages=new Map<number,number[]>();
	for(const [position,id] of ids.entries()) {
		if(id>=spans.length/3) throw Error("无效的 JSON 成员索引");
		let lo=0,hi=metrics.length;
		while(lo+1<hi) {
			const mid=(lo+hi)>>>1;
			if(starts[mid]<=id) lo=mid;
			else hi=mid;
		}
		if(!pages.has(lo)) pages.set(lo,[]);
		pages.get(lo)!.push(position);
	}
	if(pages.size*2>metrics.length) return;
	const parts:BlobPart[]=[open];
	for(const [page,positions] of pages) {
		signal.throwIfAborted();
		const text=await read(page);
		const leading=text.search(/[^ \t\r\n]/);
		if(leading<0) return;
		const bytes=new Blob([text]);
		const origin=spans[starts[page]*3]-leading;
		for(const position of positions) {
			const at=ids[position]*3;
			const start=spans[at]-origin, end=spans[at+2]-origin;
			if(start<leading || end<=start || end>bytes.size) return;
			if(position) parts[position*2]=",";
			parts[position*2+1]=bytes.slice(start,end);
		}
	}
	parts.push(close);
	return new Blob(parts);
}
