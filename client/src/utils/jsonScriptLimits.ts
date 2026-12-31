import type {PipelineSpec} from "./jsonPipeline.ts";

const stages = {filter:"过滤",sort:"排序",transform:"转换"} as const;
type Stage = keyof typeof stages;
type Probe = {
	memory:WebAssembly.Memory;
	input:(size:number)=>number;
	caught_name:()=>number;
	output:(kind:number)=>number;
	script_status:(transform:number,object:number)=>number;
};

// Probe the full-document planner, never the sample wrapper. Ordinary short
// scripts cannot reach any of the three bounds and need no WASM download.
export async function scriptWarnings(spec:PipelineSpec,object:boolean,load:()=>Promise<WebAssembly.Instance>,plans?:string[]) {
	const warnings:string[]=[];
	let wasm:Probe|undefined;
	const encoder=new TextEncoder();
	for(const stage of Object.keys(stages) as Stage[]) {
		const code=spec[stage];
		if(!code.trim()) {plans?.push(stages[stage]+" · 跳过");continue;}
		if(!plans && code.length<192) continue;
		const prior=warnings.length;
		let line=0;
		let note="";
		const size=encoder.encode(code).length;
		let limit=4096;
		if(code.length<=4096) {
			wasm??=(await load()).exports as unknown as Probe;
			const input=encoder.encode(JSON.stringify({lang:spec.lang,code}));
			const ptr=wasm.input(input.length);
			new Uint8Array(wasm.memory.buffer,ptr,input.length).set(input);
			const status=wasm.script_status(Number(stage==="transform"),Number(object));
			line=status>>>16;
			limit=status&65535;
			if(!limit && plans && stage==="transform") {
				const length=wasm.caught_name();
				if(length) {
					const name=new TextDecoder().decode(new Uint8Array(wasm.memory.buffer,wasm.output(12),length));
					note="。"+name+" 未声明，异常由空 catch 捕获，该赋值不会生效。若要读取字段，请使用 "+(object?"value.":"item.")+name;
				}
			}
		}
		if(limit===4096) warnings.push(stages[stage]+"脚本共 "+size+" 字节，超过 4096 字节上限");
		if(limit===128) warnings.push(stages[stage]+"脚本超过 128 条语句上限");
		if(limit===192) warnings.push(stages[stage]+"脚本中的单个表达式超过 192 个词法单元上限");
		const reason=warnings[prior]??(limit?"语法或调用暂不支持":"可使用 AST");
		plans?.push(stages[stage]+" · "+(limit?"原语言 · ":"")+(line?"第 "+line+" 行 · ":"")+reason+note);
	}
	return warnings;
}
