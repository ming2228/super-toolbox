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
		const result=await sampleRows(data.source,data.spec,page=>new Promise(resolve=>{
			accept=resolve;
			send({page});
		}),async(code,input)=>{
			execute??=await sandbox(data.spec.lang);
			send({script:true});
			const output=await execute(code,input);
			send({script:false});
			return output;
		});
		send({result});
	} catch(error) {send({error:error instanceof Error?error.message:String(error)});}
};
