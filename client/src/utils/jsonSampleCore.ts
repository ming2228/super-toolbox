import type {sampleDiagnostics} from "./jsonSampleDiagnostics.ts";
import {compareLosslessNumber,isLosslessNumber,parse,stringify} from "lossless-json";
import {measureMembers} from "./jsonMetrics.ts";
import type {PipelineSpec} from "./jsonPipeline.ts";
import {sampleScript} from "./jsonSampleScript.ts";

export type SampleSource={parts:number;structured:boolean;object:boolean;counts?:number[]};
export type SampleResult={after:Blob;count:number;matched?:number;errors:number;scanned:number;limited:boolean};
type Execute=(code:string,input:string)=>Promise<string>;
type Row={index:number;prefix:string;value:string|Blob;key?:unknown};
const limit=100, stopErrors=10001;
const batchBytes=512*1024;
const encoder=new TextEncoder();

// Raw pages can split a string, an escape, or even a key/value pair. Yield a
// complete member at a time and never build an object tree for the input.
function splitter(object:boolean,structured:boolean) {
	let opened=structured,quoted=false,escape=false,depth=0,carry="",oversize=false;
	function append(s:string) {
		if(oversize) return;
		const max=8*1024*1024;
		const chars=carry.length+s.length;
		if(chars>max || (chars>max/3 && new Blob([carry,s]).size>max)) oversize=true;
		if(!oversize) carry+=s;
	}
	return function* split(text:string) {
		let start=0;
		for(let i=0;i<text.length;i++) {
			const c=text[i];
			if(!opened) {
				if(/\s/.test(c)) continue;
				if(c!==(object?"{":"[")) throw Error("仅支持数组或对象预览");
				opened=true;
				start=i+1;
			} else if(quoted) {
				if(escape) escape=false;
				else if(c==="\\") escape=true;
				else if(c==='"') quoted=false;
			} else if(c==='"') quoted=true;
			else if(c==="["||c==="{") depth++;
			else if(depth && (c==="]"||c==="}")) depth--;
			else if(!depth && (c===","||c==="]"||c==="}")) {
				append(text.slice(start,i));
				if(oversize) yield null;
				else if(carry.trim()) yield carry.trim();
				carry="";
				oversize=false;
				start=i+1;
				if(c!==",") return;
			}
		}
		append(text.slice(start));
	};
}

function member(text:string,index:number,object:boolean):Row {
	if(!object) return {index,prefix:"",value:text};
	let i=1;
	for(;i<text.length;i++) {
		if(text[i]==="\\") i++;
		else if(text[i]==='"') break;
	}
	const colon=text.indexOf(":",i+1);
	if(colon<0) throw Error("无效的对象成员");
	return {index,prefix:text.slice(0,colon+1),value:text.slice(colon+1)};
}

// Script runtimes may silently collapse duplicate keys, even with identical
// values. Check the original tokens of each sampled member, never the result.
function addKey(keys:Set<string>,key:string) {
	if(keys.has(key)) throw Error("存在重复字段名，请在文本视图中修改，以免丢失数据");
	keys.add(key);
}
function checkKeys(text:string) {
	if(!text.includes("{")) return;
	const stack:Set<string>[]=[];
	for(let i=0;i<text.length;i++) {
		if(text[i]==="{") stack.push(new Set());
		else if(text[i]==="}") stack.pop();
		else if(text[i]==='"') {
			const start=i;
			while(++i<text.length && text[i]!=='"') if(text[i]==="\\") i++;
			let next=i+1;
			while(next<text.length && /\s/.test(text[next])) next++;
			if(text[next]!==":") continue;
			const keys=stack.at(-1);
			if(!keys) throw Error("无效的对象成员");
			addKey(keys,JSON.parse(text.slice(start,i+1)));
		}
	}
}

function order(a:unknown,b:unknown,desc:boolean) {
	const direction=desc?-1:1;
	if(isLosslessNumber(a) && isLosslessNumber(b)) return direction*compareLosslessNumber(a,b);
	if(a instanceof Uint8Array && b instanceof Uint8Array) {
		// The full pipeline orders strings by UTF-8 bytes.
		const x=a,y=b;
		for(let i=0;i<Math.min(x.length,y.length);i++) if(x[i]!==y[i]) return direction*(x[i]-y[i]);
		return direction*(x.length-y.length);
	}
	const rank=(x:unknown)=>isLosslessNumber(x)?0:x instanceof Uint8Array?1:2;
	const left=rank(a),right=rank(b);
	return (left-right)*(left===2||right===2?1:direction);
}

// An exact tail predicate can seek directly to the matching page without
// interpreting arbitrary source or changing index and length.
function tailStart(spec:PipelineSpec,length:number) {
	const match=(spec.lang==="php"?/^return\s+\$index\s*>=\s*\$length\s*-\s*([1-9]\d*)\s*;$/:
		/^return\s+index\s*>=\s*length\s*-\s*([1-9]\d*)\s*;?$/).exec(spec.filter.trim());
	return match?Math.max(0,length-Number(match[1])):0;
}

export async function sampleRows(source:SampleSource,spec:PipelineSpec,read:(i:number)=>Promise<string>,execute:Execute,observe?:ReturnType<typeof sampleDiagnostics>["observe"]):Promise<SampleResult> {
	const startLength=source.counts?.reduce((sum,n)=>sum+n,0)??0;
	let first=0,offset=0;
	if(source.counts) {
		const start=tailStart(spec,startLength);
		while(first<source.parts-1 && offset+source.counts[first]<=start) offset+=source.counts[first++];
	}
	const head=await read(first);
	const object=source.structured?source.object:head.trimStart().startsWith("{");
	let length=startLength;
	if(!object && !source.counts) {
		// The third argument is observable even when the script never names
		// length (e.g. arguments[2]). Count inline members without parsing them.
		if(source.parts===1) length=measureMembers(source.structured?head:head.trim().slice(1,-1))[0];
		else if([spec.filter,spec.sort,spec.transform].some(code=>
			/(?:^|[^.\w])length\b/.test(code) ||
			((spec.lang==="javascript" || spec.lang==="typescript") && /\barguments\b/.test(code)) ||
			(spec.lang==="php" && /\bfunc_get_args?\b/i.test(code))))
			throw Error("当前文件没有成员计数索引，无法在限量预览中使用 length");
	}
	const split=splitter(object,source.structured);
	const scanLimit=spec.filter?10000:spec.sort?limit:Infinity;
	const firstStage=spec.filter?"filter":spec.sort?"sort":"transform";
	const rootKeys=new Set<string>();
	let rootBytes=0;
	let errors=0, scanned=0, next=offset;
	const skip=tailStart(spec,length);
	async function stage(name:"filter"|"sort"|"transform",batch:Row[],quota:number) {
		const code=sampleScript(spec,name,object,length,quota,stopErrors-errors);
		const input=await Promise.all(batch.map(async row=>{
			const value=typeof row.value==="string"?row.value:await row.value.text();
			return "["+row.index+","+(row.prefix.slice(0,-1)||"null")+","+value+"]";
		}));
		const answers=parse(await execute(code,"["+input.join(",")+"]"));
		if(!Array.isArray(answers)||!answers.length||answers.length>batch.length) throw Error("无效的预览结果");
		// A speculative batch can extend beyond the 100th match. Validate
		// only the consumed rows, before any diagnostic or output uses them.
		if(name===firstStage) for(let i=0;i<answers.length;i++) {
			if(object) {
				const key=JSON.parse(batch[i].prefix.slice(0,-1));
				// As in the full index, bound keys retained across all batches.
				rootBytes+=encoder.encode(key).length;
				if(rootBytes>8*1024*1024) throw Error("根对象字段名合计超过 8 MiB");
				addKey(rootKeys,key);
			}
			checkKeys(input[i]);
		}
		await observe?.(name,input.slice(0,answers.length),object,length);
		const kept:Row[]=[];
		for(const [i,answer] of answers.entries()) {
			if(!Array.isArray(answer)||typeof answer[0]!=="boolean") throw Error("无效的预览记录");
			if(!answer[0]) {errors++;continue;}
			const row=batch[i];
			if(name==="filter" && !answer[1]) continue;
			if(name==="sort") {
				// The preview quota applies before sorting. Cache the UTF-8
				// key once for the first K successful rows only.
				const key=typeof answer[1]==="string"?encoder.encode(answer[1]):answer[1];
				if(key instanceof Uint8Array && key.length>4096) {errors++;continue;}
				row.key=key;
			}
			if(name==="transform") row.value=stringify(answer[1])!;
			// Release decoded page strings between batches. Later stages only
			// materialize the batch being executed, even for large members.
			if(typeof row.value==="string" && row.value.length>16384) row.value=new Blob([row.value]);
			kept.push(row);
		}
		return {kept,attempts:answers.length};
	}
	let rows:Row[]=[],batch:Row[]=[],size=0;
	const done=()=>errors>=stopErrors || rows.length>=limit || scanned>=scanLimit;
	async function flush() {
		if(!batch.length || done()) return;
		const {kept,attempts}=await stage(firstStage,batch,limit-rows.length);
		scanned+=attempts;
		rows.push(...kept);
		batch=[];
		size=0;
	}
	outer:for(let page=first;page<source.parts;page++) {
		const text=page===first?head:await read(page);
		for(const raw of split(source.structured?text+",":text)) {
			if(next<skip) {next++;continue;}
			if(raw===null) {
				await flush();
				if(done()) break outer;
				next++;
				errors++;
				scanned++;
			} else {
				batch.push(member(raw,next++,object));
				size+=encoder.encode(raw).length;
				const width=firstStage==="sort"?limit-scanned:scanned?1024:limit;
				if(batch.length>=width || size>=batchBytes || batch.length+scanned>=scanLimit) await flush();
			}
			if(done()) break outer;
		}
		await flush();
		if(done()) break;
	}
	const limited=done();
	const matched=spec.filter?rows.length:undefined;
	for(const name of ["sort","transform"] as const) {
		if(!spec[name]) continue;
		if(name!==firstStage) {
			if(errors>=stopErrors) break;
			const input=rows;
			rows=[];
			for(let pos=0;pos<input.length && errors<stopErrors;) {
				const start=pos;
				let bytes=0;
				while(pos<input.length && bytes<batchBytes) {
					const {prefix,value}=input[pos++];
					bytes+=encoder.encode(prefix).length+(typeof value==="string"?encoder.encode(value).length:value.size);
				}
				rows.push(...(await stage(name,input.slice(start,pos),limit-rows.length)).kept);
			}
		}
		if(name==="sort") rows.sort((a,b)=>order(a.key,b.key,spec.desc));
	}
	const output:BlobPart[]=[object?"{":"["];
	for(const row of rows) {
		if(output.length>1) output.push(",");
		output.push(row.prefix,row.value);
	}
	output.push(object?"}":"]");
	const after=new Blob(output);
	return {after,count:rows.length,matched,errors,scanned,limited:limited||errors>=stopErrors};
}
