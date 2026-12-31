import {ScriptFields} from "./scriptFields.ts";
import {WASI} from "@bjorn3/browser_wasi_shim";
import * as ruby from "@ruby/prism/src/nodes.js";
import type {Location} from "@ruby/prism/src/location.js";
import {parsePrism} from "@ruby/prism/src/parsePrism.js";
import {fieldIssue, type LintContext, type LintIssue} from "./lintTypes.ts";

// The package entry point imports Node's WASI. Run its parser with the same
// filesystem-free WASI shim in the browser worker and the Node test suite.
async function loadParser() {
	let bytes:ArrayBuffer;
	if (typeof location === "undefined") {
		const fs = "node:fs/promises";
		const {readFile} = await import(/* @vite-ignore */ fs);
		bytes = await readFile(new URL(import.meta.resolve("@ruby/prism/src/prism.wasm")));
	} else {
		const {default:url} = await import("@ruby/prism/src/prism.wasm?url");
		const response = await fetch(url);
		if (!response.ok) throw Error("Ruby 解析器加载失败");
		bytes = await response.arrayBuffer();
	}
	const wasi = new WASI([],[],[],{debug:false});
	const {instance} = await WebAssembly.instantiate(bytes,{wasi_snapshot_preview1:wasi.wasiImport});
	wasi.initialize(instance as WebAssembly.Instance & {exports:{memory:WebAssembly.Memory}});
	return instance.exports;
}

let parser:Promise<WebAssembly.Exports> | undefined;

export async function rubyParser() {
	return parser ??= loadParser();
}

const methods = new Set(("raise fail puts p print warn rand sleep exit abort loop gets readline caller binding " +
	"block_given? local_variables global_variables instance_variables methods object_id inspect to_s class freeze " +
	"__method__ __callee__ __dir__").split(" "));

export async function lintRuby(ctx:LintContext,writes=new ScriptFields()):Promise<LintIssue[]> {
	// Constants cannot be method parameters. Prism rejects writes to them inside methods.
	const params = ctx.reserved.filter(name => /^[a-z_][a-zA-Z0-9_]*$/.test(name));
	const prefix = `def run(${params.join(",")})\n`;
	const bytes = new TextEncoder().encode(prefix + ctx.code + "\nend");
	const result = parsePrism(await rubyParser(),bytes,{version:"3.3"});
	// Prism locations are byte offsets. The wrapper uses ASCII parameter names.
	const offsets = new Uint32Array(bytes.length+1);
	let units = 0;
	for (let i=prefix.length;i<bytes.length;i++) {
		offsets[i] = Math.min(units,ctx.code.length);
		if (bytes[i] >= 240) units += 2;
		else if (bytes[i] >= 192 || bytes[i] < 128) units++;
	}
	offsets[bytes.length] = ctx.code.length;
	function range(loc:Location) {
		const from = Math.min(offsets[loc.startOffset],ctx.code.length-1);
		return {from,to:Math.max(from+1,offsets[loc.endOffset()])};
	}
	if (result.errors.length) return result.errors.map(error => ({
		...range(error.location),message:"Ruby 语法错误：" + error.message,severity:"error",blocking:true
	}));
	const issues:LintIssue[] = [];
	for (const warning of result.warnings) {
		const unused = /^assigned but unused variable - (.+)/.exec(warning.message);
		if (unused) issues.push({...range(warning.location),message:`“${unused[1]}”未使用`,severity:"info"});
	}

	const known = new Set(methods);
	const calls:ruby.CallNode[] = [];
	const wrapper = result.value.statements.body[0];
	const body = wrapper instanceof ruby.DefNode ? wrapper.body : null;
	const last = body instanceof ruby.StatementsNode ? body.body.at(-1) : null;
	function visit(node:ruby.Node, condition=false, statements?:ruby.StatementsNode) {
		if (node instanceof ruby.DefNode) known.add(node.name);
		if (node.location.startOffset >= prefix.length && (node instanceof ruby.LocalVariableTargetNode
			|| node instanceof ruby.LocalVariableWriteNode || node instanceof ruby.LocalVariableOperatorWriteNode
			|| node instanceof ruby.LocalVariableAndWriteNode || node instanceof ruby.LocalVariableOrWriteNode
			|| node instanceof ruby.RequiredParameterNode || node instanceof ruby.OptionalParameterNode
			|| node instanceof ruby.RequiredKeywordParameterNode || node instanceof ruby.OptionalKeywordParameterNode
			|| node instanceof ruby.RestParameterNode || node instanceof ruby.KeywordRestParameterNode
			|| node instanceof ruby.BlockParameterNode || node instanceof ruby.BlockLocalVariableNode
			|| node instanceof ruby.DefNode && !node.receiver)) {
			if (node.name && ctx.reserved.includes(node.name)) {
				const loc = "nameLoc" in node && node.nameLoc || node.location;
				const {from} = range(loc);
				issues.push({from,to:from+node.name.length,message:`“${node.name}”是预置变量，不能重新声明或赋值`,
					severity:"error",blocking:true});
			}
		}
		if (node instanceof ruby.CallNode) {
			if (node.isVariableCall()) calls.push(node);
			if (node.receiver instanceof ruby.LocalVariableReadNode && node.receiver.name === ctx.root
				&& ["[]","fetch","dig","[]=","delete"].includes(node.name)) {
				const key = node.arguments_?.arguments_[0];
				if (key instanceof ruby.StringNode) {
					const {from,to} = range(key.contentLoc);
					const name=key.unescaped.value;
					if (node.name==="[]=" || node.name==="delete") {
						if(statements?.body.includes(node)) writes.record(name,range(node.location).to,range(statements.location).to,node.name==="[]=");
					} else if (!writes.has(name,from)) {
						const issue = fieldIssue(ctx,name,from,to);
						if (issue) issues.push(issue);
					}
				}
			}
		}
		if (ctx.stage === "filter" && (condition || node === last)) {
			const operator = node instanceof ruby.LocalVariableWriteNode ? node.operatorLoc
				: node instanceof ruby.CallNode ? node.equalLoc : null;
			if (operator) issues.push({...range(operator),message:"过滤条件使用了赋值，是否想用 == 比较？",severity:"warning"});
		}
		for (const child of node.compactChildNodes()) {
			const predicate = (node instanceof ruby.IfNode || node instanceof ruby.UnlessNode) && child === node.predicate;
			visit(child,predicate || node instanceof ruby.ReturnNode ||
				condition && (node instanceof ruby.ArgumentsNode || node instanceof ruby.ParenthesesNode || node instanceof ruby.StatementsNode),node instanceof ruby.StatementsNode?node:undefined);
		}
	}
	visit(result.value);
	for (const call of calls) if (!known.has(call.name))
		issues.push({...range(call.location),message:`“${call.name}”未声明`,severity:"error"});
	if (!body || last instanceof ruby.ReturnNode && !last.arguments_)
		issues.push({from:0,to:ctx.code.length,message:"脚本没有返回值",severity:"warning"});
	return issues;
}
