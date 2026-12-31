import type {Text} from "@codemirror/state";
import {memberWrites,type FieldQuery} from "./scriptFields.ts";
import type {Completion,CompletionContext} from "@codemirror/autocomplete";
import {jsonLanguage} from "@codemirror/lang-json";
import {syntaxTree} from "@codemirror/language";
import type {Language} from "./scriptEngine.ts";

type Node = ReturnType<typeof syntaxTree>["topNode"];

// The same bounded UTF-8 prefix used for preview may end inside the very
// first row. Read only its syntax and property names, never the scalar data.
function shapes(source:string) {
	const text=source.slice(0,32*1024);
	const root=jsonLanguage.parser.parse(text).topNode.firstChild;
	const rows:unknown[]=[];
	function shape(node:Node|null,depth:number):unknown {
		if(!node || depth>16) return null;
		switch(node.name) {
			case "Object": {
				const value:Record<string,unknown>=Object.create(null);
				for(const property of node.getChildren("Property")) {
					const name=property.getChild("PropertyName");
					if(!name || name.to-name.from>512) continue;
					let key:unknown;
					try {key=JSON.parse(text.slice(name.from,name.to));} catch {continue;}
					if(typeof key==="string") value[key]=shape(property.lastChild,depth+1);
				}
				return value;
			}
			case "Array": {
				const items:unknown[]=[];
				for(let n=node.firstChild;n && items.length<32;n=n.nextSibling) {
					if(n.name.length>1) items.push(shape(n,depth+1));
				}
				return items;
			}
			case "Number":return 0;
			case "String":return "";
			case "True":case "False":return false;
			default:return null;
		}
	}
	for(let n=root?.firstChild;n && rows.length<32;n=n.nextSibling) {
		if(n.name==="Property") rows.push(shape(n.lastChild,0));
		else if(n.name.length>1) rows.push(shape(n,0));
	}
	return rows;
}

const identifier=/^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u;
const luaKeyword=/^(and|break|do|else|elseif|end|false|for|function|goto|if|in|local|nil|not|or|repeat|return|then|true|until|while)$/;
function access(language:Language,key:string,operator:string) {
	const literal=JSON.stringify(key);
	const plain=/^[a-zA-Z_]\w*$/.test(key);
	if(language==="php") return plain ? "->"+key : "->{"+literal.replaceAll("$","\\$")+"}";
	if(language==="ruby") return "["+literal.replaceAll("#","\\#")+"]";
	if(language==="python") return operator===".get(" ? ".get("+literal+")" : "["+literal+"]";
	if(language==="lua") return operator==="." && plain && !luaKeyword.test(key) ? "."+key : "["+literal+"]";
	const optional=operator.startsWith("?.")?"?.":"";
	return operator.endsWith(".") && identifier.test(key) ? operator+key : optional+"["+literal+"]";
}

export type LoadFields=(doc:Text,query:FieldQuery)=>Promise<string[]>;

export function pipelineFields(language:Language,source:string,loadFields?:LoadFields) {
	const object=source.trimStart().startsWith("{");
	const prefix=language==="php"?"$":"";
	const variables=(object?["value","key"]:["item","index","length"]).map(name=>prefix+name);
	const root=variables[0];
	let cached:unknown[]|undefined;
	const rows=()=>cached??=shapes(source);

	function added(ctx:CompletionContext,pos:number) {
		const tree=syntaxTree(ctx.state);
		return memberWrites(language,ctx.state.doc.toString(),root.slice(prefix.length),
			tree.length===ctx.state.doc.length && tree.topNode.name ? tree : undefined).keysAt(pos);
	}

	function members(ctx:CompletionContext) {
		const start=Math.max(ctx.state.doc.lineAt(ctx.pos).from,ctx.pos-512);
		const before=ctx.state.sliceDoc(start,ctx.pos);
		const end=/(\?\.|\.|->|\?\.\[|\[|->\{|\.get\()(["']?)([$_\p{ID_Continue}]*)$/u.exec(before);
		if(!end) return;
		const [,operator,quote,word]=end;
		const js=language==="javascript"||language==="typescript";
		if(js && operator.endsWith(".")) return; // Use JS syntax tree and callback scopes.
		if(quote && operator.endsWith(".")) return;
		const path=before.slice(0,end.index);
		const receiver=/(?:^|[^$\w.>])(\$?(?:item|value))((?:(?:\?\.|\.|->)[$_\p{ID_Continue}]+|(?:\?\.)?\[(?:\d+|"[^"\\]*"|'[^'\\]*')\]|->\{"[^"\\]*"\}|\.get\((?:"[^"\\]*"|'[^'\\]*')\))*)$/u.exec(path);
		if(!receiver || receiver[1]!==root) return;
		const at=start+path.length-receiver[2].length-root.length;
		const token=syntaxTree(ctx.state).resolveInner(at+1,-1);
		if(/comment|string/i.test(token.name)) return;
		let values=rows();
		for(const step of receiver[2].matchAll(/(?:\?\.|\.|->)([$_\p{ID_Continue}]+)(?![\p{ID_Continue}$(])|\[(\d+)\]|["']([^"']*)["']/gu)) {
			const key=step[1]??step[3];
			const index=Number(step[2])-(language==="lua"?1:0);
			values=values.map(v=>{
				if(Array.isArray(v))return v[index];
				if(key!==undefined && v && typeof v==="object" && Object.hasOwn(v,key)) return (v as Record<string,unknown>)[key];
			});
		}
		const keys=new Set<string>();
		for(const v of values) if(v && typeof v==="object" && !Array.isArray(v)) {
			for(const key of Object.keys(v)){
				if(keys.size>=500)break;
				if(key && !/[\x00-\x1f\ud800-\udfff]/u.test(key))keys.add(key);
			}
		}
		if(!receiver[2] && ctx.state.sliceDoc(0,at).includes("=")) {
			if(language!=="lua" && language!=="ruby") return result(added(ctx,at));
			const after=ctx.state.sliceDoc(ctx.pos,ctx.pos+2);
			let to=ctx.pos+Number(!!quote && after.startsWith(quote));
			if(operator==="[" && ctx.state.sliceDoc(to,to+1)==="]") to++;
			const query={root,from:start+end.index,to};
			const promise=loadFields?loadFields(ctx.state.doc,query):
				import("./lintLuaRuby.ts").then(api=>api.luaRubyFields(language,ctx.state.doc.toString(),query));
			return promise.then(result,()=>result([]));
		}
		return result([]);
		function result(added:string[]) {
			for(const key of added) if(keys.size<500 && !/[\x00-\x1f\ud800-\udfff]/u.test(key)) keys.add(key);
			if(!keys.size)return null;
			const options:Completion[]=Array.from(keys,label=>({label,type:"property",detail:"JSON",boost:10,
				apply(view,_,from,to) {
					const insert=access(language,label,operator);
					const closing=operator.endsWith("[")?"]":operator==="->{"?"}":operator===".get("?")":"";
					const after=view.state.sliceDoc(to,to+2);
					if(quote && after.startsWith(quote)) to++;
					if(closing && view.state.sliceDoc(to,to+1)===closing)to++;
					const left=from-operator.length-quote.length;
					view.dispatch({changes:{from:left,to,insert},selection:{anchor:left+insert.length}});
				}
			}));
			return {from:ctx.pos-word.length,options};
		}
	}
	return {variables,rows,members,added};
}

export function sampleFieldNames(source:string) {
	const fields=new Set<string>();
	for(const row of shapes(source)) {
		if(row && typeof row==="object" && !Array.isArray(row))
			for(const name of Object.keys(row)) fields.add(name);
	}
	return [...fields];
}
