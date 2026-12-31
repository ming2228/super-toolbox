import type {PipelineSpec} from "./jsonPipeline.ts";

const stages=["filter","sort","transform"] as const;
export type SampleStage=typeof stages[number];
type Event={kind:"replay"|"handled"|"unsupported"|"error";line?:number;reason:string};
export type SampleReport={
	stage:SampleStage; total:number; replay:number; unsupported:number; handled:number; error:number;
	reasons:(Event & {count:number})[];
};
type Probe={
	memory:WebAssembly.Memory;
	input(size:number):number;
	output(kind:number):number;
	sample_compile(object:number,length:number):number;
	sample_batch(stage:number):number;
};
const encoder=new TextEncoder(),decoder=new TextDecoder("utf-8",{fatal:true});

// Probe only rows actually attempted by the sandbox. Never retain member contents,
// or feed computed keys / transformed values back into another stage.
export function sampleDiagnostics(spec:PipelineSpec,load:()=>Promise<WebAssembly.Instance>) {
	const reports:SampleReport[]=stages.filter(stage=>spec[stage].trim()).map(stage=>({
		stage,total:0,replay:0,unsupported:0,handled:0,error:0,reasons:[]
	}));
	let wasm:Probe|undefined;
	let failed=false;
	function write(probe:Probe,text:string) {
		const bytes=encoder.encode(text);
		const ptr=probe.input(bytes.length);
		new Uint8Array(probe.memory.buffer,ptr,bytes.length).set(bytes);
	}
	async function observe(stage:SampleStage,rows:string[],object:boolean,length:number) {
		if(failed||!rows.length) return;
		try {
			if(!wasm) {
				wasm=(await load()).exports as unknown as Probe;
				write(wasm,JSON.stringify({...spec,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}));
				if(wasm.sample_compile(Number(object),length)!==0) throw Error("样本计划编译失败");
			}
			write(wasm,"["+rows.join(",")+"]");
			const size=wasm.sample_batch(stages.indexOf(stage));
			if(size<=0) throw Error("样本检测失败");
			const values:(Event|null)[]=JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer,wasm.output(0),size)));
			if(!Array.isArray(values)||values.length!==rows.length) throw Error("样本检测数量不一致");
			const report=reports.find(r=>r.stage===stage)!;
			report.total+=rows.length;
			for(const event of values) {
				if(!event) continue;
				report[event.kind]++;
				const group=report.reasons.find(r=>r.kind===event.kind&&r.line===event.line&&r.reason===event.reason);
				if(group) group.count++;
				else report.reasons.push({...event,count:1});
			}
		} catch {
			// The original-language preview remains usable if WASM is unavailable.
			failed=true;
		}
	}
	return {observe,result:()=>failed?undefined:reports};
}
