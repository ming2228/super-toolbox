import {pipelineIndex,temporaryOutput,retainPipelineSource} from "./jsonPipelineIndex.ts";
import type {PageIndex} from "./jsonPages.ts";
import type {Language} from "../components/jsonEditor/scriptEngine.ts";

export type PipelineSpec = {lang:Language; filter:string; sort:string; desc:boolean; transform:string};
export type PipelineStats={total:number;selected:number;replayed:number;replayKept:number;transformReplay:number;
	selectionMs?:number;sortMs?:number;projectionMs?:number;documentMs?:number;elapsedMs?:number;
	readRetries?:number;readFallbacks?:number;writeMs?:number;writeCalls?:number;maxWriteMs?:number;
	truncateMs?:number;flushMs?:number;closeMs?:number;
	cacheHits?:number;cacheLookups?:number;compiled?:boolean;indexHit?:boolean;fused?:boolean;direct?:boolean;
};
export type NativeIndex = {stats?:PipelineStats;spans:string; ids:string; object:boolean};
export type PipelineRequest = {source:Blob; spec:PipelineSpec; native?:NativeIndex; handle?:FileSystemFileHandle};
export type PipelineReply = {progress:string} | {script:boolean} | {result:Blob;pages?:PageIndex;inMemory?:boolean;stats:Partial<PipelineStats>} | {error:string};

// The returned Blob is a fresh structured clone. Associate page offsets with
// that exact instance only after checking the final output length and counts.
// An incomplete index is harmless: the editor will scan as before.
function matchesOutput(pages:PageIndex,size:number,selected:number|undefined) {
	const {ranges,metrics,array,object}=pages;
	if(typeof array!=="boolean" || typeof object!=="boolean" || array===object ||
		!Array.isArray(ranges) || !ranges.length || !Array.isArray(metrics) || metrics.length!==ranges.length) return false;
	let next=1,rows=0;
	for(let i=0;i<ranges.length;i++) {
		const range=ranges[i],metric=metrics[i];
		if(!Array.isArray(range) || !Array.isArray(metric)) return false;
		const [start,end]=range,[count,lines]=metric;
		if(start!==next || !Number.isSafeInteger(end) || end<=start || end-start>(1<<20) ||
			!Number.isSafeInteger(count) || count<1 || count>end-start ||
			!Number.isSafeInteger(lines) || lines<count) return false;
		next=end+1;
		rows+=count;
	}
	return next===size && rows===selected;
}

export async function runPipeline(source:Blob, spec:PipelineSpec, signal:AbortSignal, native?:NativeIndex,temporary=false,stats:Partial<PipelineStats>={}):Promise<Blob> {
	signal.throwIfAborted();
	let output:Awaited<ReturnType<typeof temporaryOutput>>;
	const worker = new Worker(new URL("./jsonPipeline.worker.ts", import.meta.url), {type:"module"});
	let timer:ReturnType<typeof setTimeout> | undefined;
	let idleTimer:ReturnType<typeof setTimeout> | undefined;
	let disposed=false;
	let stop = () => {};
	let retained=false;
	try {
		const result=await new Promise<Blob>((resolve,reject) => {
			// Refresh only on actual advances, including individual script batches.
			function progress(stage:string) {
				clearTimeout(idleTimer);
				idleTimer=setTimeout(()=>reject(Error(stage+" 连续 45 秒无进度，已停止处理")),45000);
			}
			stop = () => reject(signal.reason);
			signal.addEventListener("abort", stop, {once:true});
			worker.onerror = event => reject(Error(event.message || "JSON 工作线程异常退出"));
			worker.onmessageerror = () => reject(Error("无法读取 JSON 工作线程结果"));
			worker.onmessage = ({data}:MessageEvent<PipelineReply>) => {
				if("progress" in data) return progress(data.progress);
				clearTimeout(timer);
				if ("result" in data) {
					if(data.inMemory){output?.release();output=undefined;}
					if(data.pages && matchesOutput(data.pages,data.result.size,data.stats.selected)) {
						pipelineIndex.set(data.result,data.pages);
					}
					Object.assign(stats,data.stats);
					resolve(data.result);
				}
				else if ("error" in data) reject(Error(data.error));
				// Match the existing script sandbox deadline per batch. Scanning a
				// large file or running many batches has no fixed overall timeout.
				else {
					progress("执行脚本");
					if(data.script) timer = setTimeout(() => reject(Error("脚本运行超时（15 秒）")), 15000);
				}
			};
			function start(prepared?:typeof output) {
				if(disposed || signal.aborted) {prepared?.release();return;}
				output=prepared;
				progress("启动 JSON 工作线程");
				worker.postMessage({source,spec,native,handle:output?.handle} satisfies PipelineRequest);
			}
			if(temporary) {
				progress("准备临时文件");
				void temporaryOutput(source.size,signal).then(start).catch(reject);
			} else start();
		});
		if(output) {output.retain(result);retained=true;}
		else retainPipelineSource(result,source);
		return result;
	} finally {
		clearTimeout(timer);
		disposed=true;
		clearTimeout(idleTimer);
		signal.removeEventListener("abort",stop);
		worker.terminate();
		// The worker may hold an exclusive access handle until termination.
		if(!retained) output?.release();
	}
}
