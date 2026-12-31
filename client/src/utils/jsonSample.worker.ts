import {sampleDiagnostics} from "./jsonSampleDiagnostics.ts";
import wasmUrl from "./json-index.wasm?url";
import {scriptWarnings} from "./jsonScriptLimits.ts";
import {sampleRows} from "./jsonSampleCore.ts";
import {sandbox} from "./jsonPipelineSandbox.ts";
import type {SampleReply,SampleRequest} from "./jsonSamplePipeline.ts";

const send=(reply:SampleReply)=>self.postMessage(reply);
let accept:((text:string)=>void)|undefined;
self.onmessage=async ({data}:MessageEvent<SampleRequest>)=>{
	if("text" in data) {
		accept?.(data.text);
		accept=undefined;
		return;
	}
	try {
		let execute:Awaited<ReturnType<typeof sandbox>>|undefined;
		let instance:Promise<WebAssembly.Instance>|undefined;
		const load=()=>instance??=fetch(wasmUrl).then(async response=>{
			if(!response.ok) throw Error("无法加载 JSON 索引模块");
			return (await WebAssembly.instantiate(await response.arrayBuffer())).instance;
		});
		const diagnostics=sampleDiagnostics(data.spec,load);
		const result=await sampleRows(data.source,data.spec,page=>new Promise(resolve=>{
			accept=resolve;
			send({page});
		}),async(code,input)=>{
			execute??=await sandbox(data.spec.lang);
			send({script:true});
			const output=await execute(code,input);
			send({script:false});
			return output;
		},diagnostics.observe);
		const plans:string[]=[];
		let warnings:string[]|null;
		try {
			warnings=await scriptWarnings(data.spec,data.source.object,load,plans);
		} catch {
			// A failed probe must not discard a successful sample.
			warnings=null;
		}
		send({result:{...result,reports:diagnostics.result(),warnings,plans:warnings?plans:[]}});
	} catch(error) {send({error:error instanceof Error?error.message:String(error)});}
};
