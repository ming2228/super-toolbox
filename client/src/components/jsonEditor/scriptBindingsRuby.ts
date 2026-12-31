import * as ruby from "@ruby/prism/src/nodes.js";
import {parsePrism} from "@ruby/prism/src/parsePrism.js";
import {rubyParser} from "./lintRuby.ts";
import type {Analysis,Binding} from "./scriptBindings.ts";

export async function analyzeRuby(code:string):Promise<Analysis> {
	const bytes = new TextEncoder().encode(code);
	const result = parsePrism(await rubyParser(),bytes,{version:"3.3"});
	const bindings:Binding[] = [];
	const unsafe = new Set<string>();
	if (result.errors.length) return {bindings,unsafe};
	const offsets = new Uint32Array(bytes.length+1);
	let units = 0;
	for (const [index,byte] of bytes.entries()) {
		offsets[index] = units;
		if (byte >= 240) units += 2;
		else if (byte >= 192 || byte < 128) units++;
	}

	// Prism depth already accounts for closure captures and block-local shadows.
	const scopes = [new Map<string,Binding>()];
	function visit(n:ruby.Node,parent?:ruby.Node) {
		const scope = n instanceof ruby.BlockNode || n instanceof ruby.LambdaNode || n instanceof ruby.DefNode
			|| n instanceof ruby.ModuleNode || n instanceof ruby.ClassNode || n instanceof ruby.SingletonClassNode;
		if (scope) scopes.push(new Map());
		if (n instanceof ruby.LocalVariableReadNode || n instanceof ruby.LocalVariableWriteNode
			|| n instanceof ruby.LocalVariableTargetNode || n instanceof ruby.LocalVariableOperatorWriteNode
			|| n instanceof ruby.LocalVariableAndWriteNode || n instanceof ruby.LocalVariableOrWriteNode
			|| n instanceof ruby.RequiredParameterNode || n instanceof ruby.OptionalParameterNode
			|| n instanceof ruby.RequiredKeywordParameterNode || n instanceof ruby.OptionalKeywordParameterNode
			|| n instanceof ruby.RestParameterNode || n instanceof ruby.KeywordRestParameterNode
			|| n instanceof ruby.BlockParameterNode || n instanceof ruby.BlockLocalVariableNode) {
			const name = n.name;
			const owner = scopes.at(-1-("depth" in n ? n.depth : 0));
			if (name && owner) {
				const loc = "nameLoc" in n && n.nameLoc || n.location;
				const from = offsets[loc.startOffset];
				if (n instanceof ruby.RequiredKeywordParameterNode || n instanceof ruby.OptionalKeywordParameterNode
					|| parent instanceof ruby.ImplicitNode) unsafe.add(name);
				let binding = owner.get(name);
				if (!binding && !(n instanceof ruby.LocalVariableReadNode)) {
					binding = {name,definition:from,ranges:[]};
					owner.set(name,binding);
					bindings.push(binding);
				}
				binding?.ranges.push({from,to:from+name.length});
			}
		}
		for (const child of n.compactChildNodes()) visit(child,n);
		if (scope) scopes.pop();
	}
	visit(result.value);
	return {bindings,unsafe};
}
