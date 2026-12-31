import {parse,stringify} from "lossless-json";
import {originalScripts} from "./jsonPipelineCore.ts";
import {pipelineScript} from "./jsonPipelineScript.ts";
import {sandbox} from "./jsonPipelineSandbox.ts";
import type {PipelineSpec} from "./jsonPipeline.ts";

export type Replay={spec:PipelineSpec;object:boolean;length:number;rows:string[];transform:boolean};

// A dedicated worker serves one preview. Reuse its compiled runtime across
// sequential batches and terminate it on completion, error or cancellation.
let session:ReturnType<typeof sandbox>|undefined;
self.onmessage=async({data}:MessageEvent<Replay>)=>{
	try {
		const {spec,object,length,rows,transform}=data;
		const execute=await (session??=sandbox(spec.lang));
		const replies:string[]=[];
		if(transform) {
			const code=pipelineScript(spec,object,length,true);
			let bytes=0;
			const encoder=new TextEncoder();
			for(let i=0;i<rows.length;i+=128) {
				const batch=rows.slice(i,i+128);
				const result=parse(await execute(code,"["+batch.join(",")+"]"));
				if(!Array.isArray(result)||result.length!==batch.length) throw Error("转换脚本返回的行数不匹配");
				for(const value of result) {
					const raw=stringify(value);
					if(raw===undefined) throw Error("转换脚本需要返回 JSON 值");
					const size=encoder.encode(raw).length;
					bytes+=size;
					if(size>8<<20 || bytes>16<<20) throw Error("原语言转换结果过大");
					replies.push(raw);
				}
			}
		} else {
			const select=originalScripts(spec,object,length,async(code,input)=>execute(code,input));
			for(const batch of rows) replies.push(await select(batch));
		}
		self.postMessage({replies});
	} catch(error) { self.postMessage({error:String(error)}); }
};
