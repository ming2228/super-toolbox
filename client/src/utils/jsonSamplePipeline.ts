import type {SampleReport} from "./jsonSampleDiagnostics.ts";
import type {JsonEditorFile} from "./jsonFile.ts";
import type {PipelineSpec} from "./jsonPipeline.ts";
import type {SampleResult,SampleSource} from "./jsonSampleCore.ts";
import {loadMetrics,readPage} from "./largeJson.tsx";

export type SampleRequest={spec:PipelineSpec;source:SampleSource}|{text:string};
type CheckedSample=SampleResult & {warnings:string[]|null;plans:string[];reports?:SampleReport[]};
export type SampleReply={page:number}|{script:boolean}|{result:CheckedSample}|{error:string};

// Keep file access in the UI's account context. The worker requests one page
// only when it has exhausted the previous page without reaching the quota.
export async function samplePipeline(file:JsonEditorFile,spec:PipelineSpec,signal:AbortSignal) {
	signal.throwIfAborted();
	const meta=file.large;
	const source:SampleSource={parts:meta?.parts??1,structured:!!(meta?.array||meta?.object),object:meta?!!meta.object:file.content.trimStart().startsWith("{")};
	if(meta?.array) {
		const counts=meta.metrics??await loadMetrics(file.id,meta,signal);
		source.counts=counts.map(pair=>pair[0]);
	}
	signal.throwIfAborted();
	const worker=new Worker(new URL("./jsonSample.worker.ts",import.meta.url),{type:"module"});
	let timer:ReturnType<typeof setTimeout>|undefined;
	let abort=()=>{};
	try {
		return await new Promise<CheckedSample>((resolve,reject)=>{
			abort=()=>reject(signal.reason);
			signal.addEventListener("abort",abort,{once:true});
			worker.onerror=e=>reject(Error(e.message||"预览线程异常退出"));
			worker.onmessageerror=()=>reject(Error("无法读取预览结果"));
			worker.onmessage=async ({data}:MessageEvent<SampleReply>)=>{
				clearTimeout(timer);
				if("result" in data) resolve(data.result);
				else if("error" in data) reject(Error(data.error));
				else if("page" in data) {
					try {
						const text=meta?await readPage(file.id,meta,data.page):file.content;
						signal.throwIfAborted();
						worker.postMessage({text} satisfies SampleRequest);
					} catch(error) {reject(error);}
				} else if(data.script) timer=setTimeout(()=>reject(Error("脚本运行超时（15 秒）")),15000);
			};
			worker.postMessage({source,spec} satisfies SampleRequest);
		});
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort",abort);
		worker.terminate();
	}
}
