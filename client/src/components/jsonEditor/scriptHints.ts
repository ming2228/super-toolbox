import {syntaxTree} from "@codemirror/language";
import {StateEffect, StateField, type EditorState, type Extension} from "@codemirror/state";
import {EditorView, hoverTooltip, showTooltip, type Tooltip} from "@codemirror/view";
import {LosslessNumber} from "lossless-json";
import {parseDatabaseJson} from "./databaseJson.ts";
import {scriptDependencies} from "./scriptApis.ts";
import type {Language} from "./scriptEngine.ts";

export interface HintContext {
	language:Language;
	source:string;
	pipeline?:boolean;
	fields?:readonly {name:string}[];
	samples?:Record<string,unknown[]>;
}

const limit=32;
const prefixLength=32*1024;
type Samples=Record<string,unknown[]>;

// A preview can end in the middle of a record. Keep only complete entries,
// never infer the total length from the number of records in a prefix.
function jsonInputs(ctx:HintContext):Samples {
	const text=ctx.source.slice(0,prefixLength).trimStart();
	const object=text.startsWith("{");
	let root:unknown;
	let complete=false;
	try {
		root=parseDatabaseJson(text);
		complete=true;
	} catch {
		if(!object && !text.startsWith("[")) return {data:[]};
		let depth=1;
		let quoted=false;
		let end=1;
		let count=0;
		for(let i=1;i<text.length && count<limit;i++) {
			const c=text[i];
			if(quoted) {
				if(c==="\\") i++;
				else if(c==='"') quoted=false;
			} else if(c==='"') quoted=true;
			else if(c==="{" || c==="[") depth++;
			else if(c==="}" || c==="]") depth--;
			else if(depth===1 && c===",") {end=i;count++;}
		}
		try {root=parseDatabaseJson(text.slice(0,end)+(object?"}":"]"));}
		catch {return {};}
	}
	if(!ctx.pipeline) return {data:!complete && root && typeof root==="object" && !Object.keys(root).length?[]:[root]};
	if(Array.isArray(root)) {
		const item=root.slice(0,limit);
		return {item,index:item.map((_,i)=>i),length:complete?[root.length]:[]};
	}
	if(root && typeof root==="object") {
		const key=Object.keys(root).slice(0,limit);
		return {key,value:key.map(k=>(root as Record<string,unknown>)[k])};
	}
	return {};
}

function field(values:unknown[],key:string) {
	return values.map(v=>v!=null && !(v instanceof LosslessNumber) && Object.hasOwn(v,key)
		? (v as Record<string,unknown>)[key] : undefined);
}

function kind(value:unknown) {
	if(value instanceof LosslessNumber) return "number";
	if(value===null) return "null";
	return Array.isArray(value)?"array":typeof value;
}

function short(text:string) {return text.length>90?text.slice(0,90)+"…":text;}
function preview(value:unknown,depth=0):string {
	if(typeof value==="string") return JSON.stringify(short(value));
	if(value instanceof LosslessNumber) return short(value.value);
	if(value===null || typeof value!=="object") return String(value);
	const array=Array.isArray(value);
	if(depth>=2) return array?"[…]":"{…}";
	const parts:string[]=[];
	for(const k in value) {
		if(!Object.hasOwn(value,k)) continue;
		if(parts.length>=3) {parts.push("…");break;}
		parts.push((array?"":JSON.stringify(short(k))+": ")+preview((value as Record<string,unknown>)[k],depth+1));
	}
	return short(array?"["+parts.join(", ")+"]":"{"+parts.join(", ")+"}");
}

function describe(path:string,values:unknown[]) {
	const present=values.filter(v=>v!==undefined);
	const types=[...new Set(present.map(kind))];
	const examples=new Set<string>();
	for(const v of present) {
		if(examples.size===3) break;
		examples.add(preview(v));
	}
	const missing=values.length-present.length;
	const nulls=present.filter(v=>v===null).length;
	const title=path+" · "+(types.join(" | ") || (values.length?"缺失":"暂无完整样本"));
	const stats="样本 "+values.length+" · 缺失 "+missing+" · null "+nulls;
	return [title,stats,...(examples.size?["样本值 "+[...examples].join("，")]:[])];
}

type Api={signature:string;description:string;example:string};
function catalog(language:Language) {
	const map=new Map<string,Api>();
	for(const {apis,intro} of scriptDependencies[language]) {
		for(const [signature,description,example] of apis) {
			const key=signature.replace(/\([^()]*\)$/,"").replace(/\([^()]*\)/g,"()");
			if(!map.has(key)) map.set(key,{signature,description,example});
			const owner=/^(\w+)(\([^)]*\))?[.:]/.exec(signature);
			if(owner && !map.has(owner[1])) map.set(owner[1],{signature:owner[1]+(owner[2]??""),description:intro,example});
		}
	}
	return map;
}

const catalogs=new Map<Language,Map<string,Api>>();
function lookup(language:Language,key:string) {
	if(!catalogs.has(language)) catalogs.set(language,catalog(language));
	return catalogs.get(language)!.get(key);
}

type Token={text:string;from:number;to:number;open?:number;arg:number};
function isOperator(text:string,language:Language) {
	return text==="." || text==="?." || (text===":" && language==="lua") || (text==="->" && language==="php");
}

// Use the active language's syntax tree to skip comments and literals. The
// delimiter stack keeps commas inside nested calls, arrays and objects local.
function scan(state:EditorState,pos:number,hover=false) {
	const start=Math.max(0,pos-4096);
	const text=state.sliceDoc(start,hover?Math.min(state.doc.length,pos+512):pos);
	const tree=syntaxTree(state);
	const pattern=/[$_\p{ID_Continue}]+|->|\?\.|\S/gu;
	const tokens:Token[]=[];
	const stack:number[]=[];
	let match:RegExpExecArray|null;
	while((match=pattern.exec(text))) {
		const from=start+match.index;
		if(from>pos || (!hover && from===pos)) break;
		const node=tree.resolveInner(from,1);
		let raw=match[0];
		if(/comment|string|regexp/i.test(node.name)) {
			pattern.lastIndex=Math.max(pattern.lastIndex,Math.min(text.length,node.to-start));
			if(!/string/i.test(node.name)) continue;
			raw=state.sliceDoc(Math.max(start,node.from),start+pattern.lastIndex);
		}
		const token:Token={text:raw,from,to:start+pattern.lastIndex,arg:0};
		if("([{".includes(raw)) stack.push(tokens.length);
		else if(")]}".includes(raw)) token.open=stack.pop();
		else if(raw==="," && stack.length) tokens[stack.at(-1)!].arg++;
		tokens.push(token);
	}
	return {tokens,stack};
}

function apiAt(tokens:Token[],i:number,language:Language) {
	const name=tokens[i]?.text;
	if(!name) return;
	const op=tokens[i-1]?.text;
	if(!isOperator(op,language)) return lookup(language,name);
	let cursor=i-2;
	const called=tokens[cursor]?.text===")";
	while(tokens[cursor]?.text===")") {
		cursor=(tokens[cursor].open??0)-1;
		if(!isOperator(tokens[cursor-1]?.text,language)) break;
		cursor-=2;
	}
	if(cursor<0 || isOperator(tokens[cursor-1]?.text,language)) return;
	return lookup(language,tokens[cursor].text+(called?"()":"")+op+name);
}

export function signatureAt(state:EditorState,pos:number,language:Language) {
	const {tokens,stack}=scan(state,pos);
	const i=stack.at(-1);
	if(i===undefined || tokens[i].text!=="(") return;
	const api=apiAt(tokens,i-1,language);
	if(!api) return;
	const args=/\(([^()]*)\)$/.exec(api.signature);
	if(!args?.[1]) return;
	const params=args[1].split(/,\s*/);
	const index=tokens[i].arg;
	const active=params.at(-1)?.startsWith("...")?Math.min(index,params.length-1):index;
	return {prefix:api.signature.slice(0,args.index+1),params,active,description:api.description};
}

type Path={values:unknown[];from:number};

function resolvePath(state:EditorState,tokens:Token[],i:number,ctx:HintContext,inputs:Samples,depth=0):Path|undefined {
	if(i<0 || depth>32) return;
	const raw=tokens[i].text;
	let key=raw;
	let receiver=i-2;
	if(/^["']/.test(raw) || /^\d+$/.test(raw)) {
		if(tokens[i-1]?.text==="(" && tokens[i-2]?.text==="get" && tokens[i-3]?.text===".") receiver=i-4;
		else if(tokens[i-1]?.text==="{" && tokens[i-2]?.text==="->") receiver=i-3;
		else if(tokens[i-1]?.text==="[") receiver=tokens[i-2]?.text==="?."?i-3:i-2;
		else return;
		if(raw.startsWith('"')) {
			try {key=JSON.parse(raw);} catch {return;}
		} else if(raw.startsWith("'")) key=raw.slice(1,-1);
		else if(ctx.language==="lua") key=String(Number(raw)-1);
	} else if(!isOperator(tokens[i-1]?.text,ctx.language)) {
		if((ctx.language==="php")!==raw.startsWith("$")) return;
		const name=raw.replace(/^\$/,"");
		const from=tokens[i].from;
		if(ctx.language==="javascript" || ctx.language==="typescript") {
			// Match the completion engine's callback scopes, including nested arrays.
			for(let node=syntaxTree(state).resolveInner(from,1).parent;node;node=node.parent) {
				if(node.name!=="ArrowFunction" && node.name!=="FunctionExpression") continue;
				const params=node.getChild("ParamList")?.getChildren("VariableDefinition")??[];
				const index=params.findIndex(p=>state.sliceDoc(p.from,p.to)===name);
				if(index<0) continue;
				const target=node.parent?.prevSibling;
				if(target?.name!=="MemberExpression" || !target.lastChild || !target.firstChild) return;
				const method=state.sliceDoc(target.lastChild.from,target.lastChild.to);
				if(!/^(map|filter|find|findIndex|some|every|forEach|flatMap|reduce|sort)$/.test(method)) return;
				if(method==="reduce"?index!==1:index>(method==="sort"?1:0)) return;
				let j=tokens.findLastIndex(t=>t.to===target.firstChild!.to);
				if(tokens[j]?.text==="]") j--;
				const parent=resolvePath(state,tokens,j,ctx,inputs,depth+1);
				if(!parent) return;
				const values=parent.values.flatMap(v=>Array.isArray(v)?v.slice(0,limit):[]).slice(0,limit);
				return {from,values};
			}
		}
		if(Object.hasOwn(inputs,name)) return {from,values:inputs[name].slice(0,limit)};
		if(ctx.fields && /^(data|raw|row|rawRow|index|column|columnType)$/.test(name)) return {from,values:[]};
		return;
	}
	if(/^[\])}]$/.test(tokens[receiver]?.text)) receiver--;
	const parent=resolvePath(state,tokens,receiver,ctx,inputs,depth+1);
	if(parent) return {from:parent.from,values:field(parent.values,key)};
}

export function hintAt(state:EditorState,pos:number,ctx:HintContext,inputs=()=>jsonInputs(ctx)) {
	const {tokens}=scan(state,pos,true);
	const i=tokens.length-1;
	const token=tokens[i];
	if(!token || pos>token.to) return;
	const {from,to}=token;
	const api=apiAt(tokens,i,ctx.language);
	if(api) return {from,to,lines:[api.signature,api.description,api.example]};
	const path=resolvePath(state,tokens,i,ctx,ctx.samples??(ctx.fields?{}:inputs()));
	if(!path) return;
	const closing=/^["'\d]/.test(token.text) && /^[)\]}]$/.test(state.sliceDoc(to,to+1));
	return {from,to,lines:describe(state.sliceDoc(path.from,to+Number(closing)),path.values)};
}

function tooltip(pos:number,className:string,render:(dom:HTMLElement)=>void,end?:number):Tooltip {
	return {pos,end,above:true,create() {
		const dom=document.createElement("div");
		dom.className=className;
		render(dom);
		return {dom};
	}};
}

export function scriptHints(get:()=>HintContext):Extension {
	let cache:{prefix:string;pipeline?:boolean;inputs:Samples}|undefined;
	function inputs(ctx:HintContext) {
		const prefix=ctx.source.slice(0,prefixLength);
		if(!cache || cache.prefix!==prefix || cache.pipeline!==ctx.pipeline)
			cache={prefix,pipeline:ctx.pipeline,inputs:jsonInputs(ctx)};
		return cache.inputs;
	}
	const focus=StateEffect.define<boolean>();
	const focused=StateField.define({
		create:()=>false,
		update(value,tr) {
			for(const effect of tr.effects) if(effect.is(focus)) return effect.value;
			return value;
		}
	});
	return [
		focused,EditorView.focusChangeEffect.of((_,on)=>focus.of(on)),
		hoverTooltip((view,pos,side)=>{
			const ctx=get();
			const hint=hintAt(view.state,Math.max(0,pos-(side<0?1:0)),ctx,()=>inputs(ctx));
			if(!hint || (hint.from===pos && side<0) || (hint.to===pos && side>0)) return null;
			return tooltip(hint.from,"cm-script-hover",dom=>{
				for(const line of hint.lines) {
					const row=document.createElement("div");
					row.textContent=line;
					dom.append(row);
				}
			},hint.to);
		},{hoverTime:350,hideOnChange:true}),
		showTooltip.compute([focused,"doc","selection"],state=>{
			const {head,empty}=state.selection.main;
			if(!state.field(focused) || !empty) return null;
			const sig=signatureAt(state,head,get().language);
			if(!sig) return null;
			return tooltip(head,"cm-script-signature",dom=>{
				dom.append(sig.prefix);
				sig.params.forEach((param,i)=>{
					if(i) dom.append(", ");
					const node=document.createElement(i===sig.active?"strong":"span");
					node.textContent=param;
					dom.append(node);
				});
				dom.append(") · "+sig.description);
			});
		}),
		EditorView.baseTheme({
			".cm-script-hover, .cm-script-signature":{padding:"6px 10px",maxWidth:"min(420px, 75vw)",whiteSpace:"pre-wrap",overflowWrap:"anywhere",fontSize:"13px",lineHeight:"1.6"},
			".cm-script-hover > div:first-child":{fontWeight:"bold"},
			".cm-script-signature strong":{color:"#fff",backgroundColor:"#245b9a",borderRadius:"3px",padding:"1px 3px"}
		})
	];
}
