import type {Language} from "./scriptEngine.ts";
import type {FieldQuery} from "./scriptFields.ts";
import {ScriptFields} from "./scriptFields.ts";
import type {Identifier, Node as LuaNode} from "luaparse";
import {fieldIssue, type LintContext, type LintIssue} from "./lintTypes.ts";

const luaGlobals = new Set(("assert error ipairs pairs next select tonumber tostring type print math string table utf8 " +
	"os null array decimal stringifyJson tryParseJson _ENV").split(" "));

function range(node:LuaNode) {
	// luaparse supplies UTF-16 ranges with ranges:true, omitted by @types/luaparse.
	const [from,to] = (node as LuaNode & {range:[number,number]}).range;
	return {from,to};
}

// Wasmoon supports Lua 5.4. Mask local attributes that the 5.3 grammar
// predates, using tokens so comments and string literals stay untouched.
export function luaSource(lua:typeof import("luaparse"),code:string) {
	if (!/<\s*(const|close)\s*>/.test(code)) return code;
	const lexer = lua.parse({wait:true,luaVersion:"5.3",comments:false});
	lexer.write(code);
	let token = lexer.lex();
	const chunks:string[] = [];
	let start = 0;
	while (token.type !== 1) {
		const declaration = token.value === "local";
		token = lexer.lex();
		if (!declaration) continue;
		while (token.type === 8) { // Identifier
			token = lexer.lex();
			if (token.value === "<") {
				const from = token.range[0];
				const name = lexer.lex().value;
				if ((name !== "const" && name !== "close") || (token = lexer.lex()).value !== ">") return code;
				chunks.push(code.slice(start,from)," ".repeat(token.range[1]-from));
				start = token.range[1];
				token = lexer.lex();
			}
			if (token.value !== ",") break;
			token = lexer.lex();
		}
	}
	return chunks.join("") + code.slice(start);
}

async function lintLua(ctx:LintContext,writes:ScriptFields):Promise<LintIssue[]> {
	const {default:lua} = await import("luaparse");
	let tree;
	try {
		tree = lua.parse(luaSource(lua,ctx.code),{luaVersion:"5.3",comments:false,ranges:true});
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		const index = (error as SyntaxError & {index:number}).index;
		const from = Math.max(0, Math.min(index,ctx.code.length-1));
		const hint = ctx.stage === "filter" && ctx.code[index] === "=" ? "，是否想用 == 比较？" : "";
		return [{from,to:from+1,message:"Lua 语法错误：" + error.message + hint,severity:"error",blocking:true}];
	}

	const issues:LintIssue[] = [];
	const globals = new Set([...luaGlobals,...ctx.reserved]);
	const scopes = [new Map<string,Identifier>()];
	const unused = new Set<Identifier>();
	let returned = false;
	let scopeEnd=ctx.code.length;
	function bind(id:Identifier,local:boolean,checkUnused=false) {
		if (ctx.reserved.includes(id.name)) {
			issues.push({...range(id),message:`“${id.name}”是预置变量，不能重新声明或赋值`,severity:"error",blocking:true});
		} else if (local) {
			scopes.at(-1)!.set(id.name,id);
			if (checkUnused && !id.name.startsWith("_")) unused.add(id);
		} else if (!scopes.some(scope => scope.has(id.name))) globals.add(id.name);
	}
	function visit(node:LuaNode, nested=false, write=false, assigned?:{end:number;present:boolean}) {
		const walk = (child:LuaNode) => visit(child,nested);
		const block = (body:LuaNode[],params:LuaNode[]=[],fn=false,self?:Identifier) => {
			const outerEnd=scopeEnd;
			scopeEnd=range(node).to;
			scopes.push(new Map());
			if (self) scopes.at(-1)!.set("self",self);
			for (const param of params) if (param.type === "Identifier") bind(param,true);
			for (const child of body) visit(child,nested || fn);
			scopes.pop();
			scopeEnd=outerEnd;
		};
		switch (node.type) {
			case "Identifier": {
				const id = scopes.findLast(scope => scope.has(node.name))?.get(node.name);
				if (id) unused.delete(id);
				else if (!globals.has(node.name))
					issues.push({...range(node),message:`“${node.name}”未声明`,severity:"error"});
				break;
			}
			case "FunctionDeclaration":
				if (node.identifier?.type === "Identifier") bind(node.identifier,node.isLocal,node.isLocal);
				else if (node.identifier) visit(node.identifier,nested,true);
				block(node.body,node.parameters,true,node.identifier?.type === "MemberExpression"
					&& node.identifier.indexer === ":" ? node.identifier.identifier : undefined);
				break;
			case "LocalStatement":
				node.init.forEach(walk);
				node.variables.forEach(id => bind(id,true,true));
				break;
			case "AssignmentStatement":
				node.init.forEach(walk);
				for (const [index,target] of node.variables.entries()) {
					if (target.type === "Identifier") bind(target,false);
					else {
						visit(target,nested,true,{end:range(node).to,present:node.init[index]?.type!=="NilLiteral"});
						if (!nested && ctx.stage === "filter")
							issues.push({...range(target),message:"过滤脚本修改了字段，是否想用 == 比较？",severity:"warning"});
					}
				}
				break;
			case "MemberExpression":
			case "IndexExpression": {
				walk(node.base);
				const key = node.type === "MemberExpression" ? node.identifier : node.index;
				if (node.type === "IndexExpression") walk(key);
				if (node.base.type !== "Identifier" || node.base.name !== ctx.root) break;
				let name;
				const loc = range(key);
				if (node.type === "MemberExpression" && node.indexer === ".") name = node.identifier.name;
				else if (key.type === "StringLiteral" && /^["'][^\\]*["']$/.test(key.raw)) {
					name = key.raw.slice(1,-1);
					loc.from++;
					loc.to--;
				}
				if (name && assigned) writes.record(name,assigned.end,scopeEnd,assigned.present);
				else if (name && !write && !writes.has(name,loc.from)) {
					const issue = fieldIssue(ctx,name,loc.from,loc.to);
					if (issue) issues.push(issue);
				}
				break;
			}
			case "ForNumericStatement":
				walk(node.start);
				walk(node.end);
				if (node.step) walk(node.step);
				block(node.body,[node.variable]);
				break;
			case "ForGenericStatement":
				node.iterators.forEach(walk);
				block(node.body,node.variables);
				break;
			case "RepeatStatement":
				block([...node.body,node.condition]);
				break;
			case "IfClause": case "ElseifClause": case "WhileStatement":
				walk(node.condition);
				block(node.body);
				break;
			case "DoStatement": case "ElseClause":
				block(node.body);
				break;
			case "ReturnStatement":
				if (!nested && node.arguments.length) returned = true;
				node.arguments.forEach(walk);
				break;
			case "TableKeyString": walk(node.value); break;
			case "LabelStatement": case "GotoStatement": break;
			default:
				for (const value of Object.values(node)) {
					if (Array.isArray(value)) {
						for (const child of value) if (child?.type) walk(child);
					} else if (value?.type) walk(value);
				}
		}
	}
	visit(tree);
	for (const id of unused) issues.push({...range(id),message:`“${id.name}”未使用`,severity:"info"});
	if (!returned && tree.body.length) issues.push({...range(tree.body[0]),message:"缺少 return 返回值",severity:"warning"});
	return issues;
}

export async function lintLuaRuby(ctx:LintContext,writes=new ScriptFields()):Promise<LintIssue[]> {
	if (!ctx.code.trim()) return [];
	if (ctx.lang === "lua") return lintLua(ctx,writes);
	return (await import("./lintRuby.ts")).lintRuby(ctx,writes);
}

// Complete an unfinished access before handing it to strict parsers. A call
// also makes a standalone "item." a valid statement in Lua.
export async function luaRubyFields(lang:Language,code:string,query:FieldQuery) {
	const {root,from,to}=query;
	const placeholder=lang==="lua"?'["__field"]()':'["__field"]';
	const writes=new ScriptFields();
	await lintLuaRuby({lang,code:code.slice(0,from)+placeholder+code.slice(to),stage:"transform",root,reserved:[root],fields:[]},writes);
	return writes.keysAt(from);
}
