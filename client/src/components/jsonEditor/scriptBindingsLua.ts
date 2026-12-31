import lua, {type Node, type Identifier} from "luaparse";
import {luaSource} from "./lintLuaRuby.ts";
import type {Analysis,Binding} from "./scriptBindings.ts";

export function analyzeLua(code:string):Analysis {
	const bindings:Binding[] = [];
	const unsafe = new Set<string>();
	let tree;
	try {
		tree = lua.parse(luaSource(lua,code),{luaVersion:"5.3",comments:false,ranges:true});
	} catch (error) {
		if (error instanceof SyntaxError) return {bindings,unsafe};
		throw error;
	}
	const scopes = [new Map<string,Binding|null>()];
	function identifier(id:Identifier,declare=false) {
		const [from,to] = (id as Identifier & {range:[number,number]}).range;
		const name = id.name;
		if (declare) {
			const binding = {name,definition:from,ranges:[{from,to}]};
			bindings.push(binding);
			scopes.at(-1)!.set(name,binding);
		} else {
			scopes.findLast(s => s.has(name))?.get(name)?.ranges.push({from,to});
		}
	}
	function block(body:Node[],parameters:Node[]=[],method=false) {
		scopes.push(new Map());
		if (method) scopes.at(-1)!.set("self",null);
		for (const p of parameters) if (p.type === "Identifier") identifier(p,true);
		body.forEach(visit);
		scopes.pop();
	}
	function visit(n:Node):void {
		switch (n.type) {
			case "Identifier": return identifier(n);
			case "LocalStatement":
				n.init.forEach(visit);
				n.variables.forEach(v => identifier(v,true));
				return;
			case "FunctionDeclaration":
				if (n.identifier?.type === "Identifier") identifier(n.identifier,n.isLocal);
				else if (n.identifier) visit(n.identifier);
				return block(n.body,n.parameters,n.identifier?.type === "MemberExpression" && n.identifier.indexer === ":");
			case "ForNumericStatement":
				visit(n.start);
				visit(n.end);
				if (n.step) visit(n.step);
				return block(n.body,[n.variable]);
			case "ForGenericStatement":
				n.iterators.forEach(visit);
				return block(n.body,n.variables);
			case "RepeatStatement": return block([...n.body,n.condition]);
			case "IfClause": case "ElseifClause": case "WhileStatement":
				visit(n.condition);
				return block(n.body);
			case "DoStatement": case "ElseClause": return block(n.body);
			case "MemberExpression": return visit(n.base);
			case "TableKeyString": return visit(n.value);
			case "LabelStatement": case "GotoStatement": return;
			default:
				for (const child of Object.values(n)) {
					if (Array.isArray(child)) {
						for (const part of child) if (part?.type) visit(part);
					} else if (child?.type) visit(child);
				}
		}
	}
	visit(tree);
	return {bindings,unsafe};
}
