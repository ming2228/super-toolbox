import {temporaryOutput} from "./jsonPipelineIndex.ts";
import type {Language} from "../components/jsonEditor/scriptEngine.ts";

export type PipelineSpec = {lang:Language; filter:string; sort:string; desc:boolean; transform:string};
export type NativeIndex = {spans:string; ids:string; object:boolean};
export type PipelineRequest = {source:Blob; spec:PipelineSpec; native?:NativeIndex; handle?:FileSystemFileHandle};
export type PipelineReply = {script:boolean} | {result:Blob} | {error:string};

export async function runPipeline(source:Blob, spec:PipelineSpec, signal:AbortSignal, native?:NativeIndex,temporary=false):Promise<Blob> {
	signal.throwIfAborted();
	let output:Awaited<ReturnType<typeof temporaryOutput>>;
	const worker = new Worker(new URL("./jsonPipeline.worker.ts", import.meta.url), {type:"module"});
	let timer:ReturnType<typeof setTimeout> | undefined;
	let stop = () => {};
	try {
		if(temporary && source.size>10*1024*1024) output=await temporaryOutput();
		signal.throwIfAborted();
		const result=await new Promise<Blob>((resolve,reject) => {
			stop = () => reject(signal.reason);
			signal.addEventListener("abort", stop, {once:true});
			worker.onerror = event => reject(Error(event.message || "JSON 工作线程异常退出"));
			worker.onmessageerror = () => reject(Error("无法读取 JSON 工作线程结果"));
			worker.onmessage = ({data}:MessageEvent<PipelineReply>) => {
				clearTimeout(timer);
				if ("result" in data) resolve(data.result);
				else if ("error" in data) reject(Error(data.error));
				// Match the existing script sandbox deadline per batch. Scanning a
				// large file or running many batches has no fixed overall timeout.
				else if (data.script) timer = setTimeout(() => reject(Error("脚本运行超时（15 秒）")), 15000);
			};
			worker.postMessage({source,spec,native,handle:output?.handle} satisfies PipelineRequest);
		});
		output?.retain(result);
		return result;
	} catch(error) {
		output?.release();
		throw error;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort",stop);
		worker.terminate();
	}
}
