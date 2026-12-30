import wasmUrl from "./json-index.wasm?url";
import {sandbox} from "./jsonPipelineSandbox.ts";
import {processJson} from "./jsonPipelineCore.ts";
import type {PipelineReply, PipelineRequest} from "./jsonPipeline.ts";

function reply(data:PipelineReply) {
	self.postMessage(data);
}

self.onmessage = async ({data:{source,spec,native,handle}}:MessageEvent<PipelineRequest>) => {
	let writer:FileSystemWritableFileStream|undefined;
	try {
		let index:WebAssembly.Instance | undefined;
		if (!native || spec.transform) {
			const response = await fetch(wasmUrl);
			if (!response.ok) throw Error("无法加载 JSON 索引模块");
			index = (await WebAssembly.instantiate(await response.arrayBuffer())).instance;
		}
		let execute:Awaited<ReturnType<typeof sandbox>> | undefined;
		if(handle) writer=await handle.createWritable();
		const result = await processJson(native ?? index!,source,spec,async (code,input) => {
			execute ??= await sandbox(spec.lang);
			reply({script:true});
			const output = await execute(code,input);
			reply({script:false});
			return output;
		},index,writer ? chunk=>writer!.write(chunk) : undefined);
		await writer?.close();
		reply({result:handle ? await handle.getFile() : result});
	} catch (error) {
		await writer?.abort().catch(()=>{});
		reply({error:error instanceof Error ? error.message : String(error)});
	}
};
