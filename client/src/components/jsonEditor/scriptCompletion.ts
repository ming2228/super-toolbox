import type {Completion, CompletionContext} from "@codemirror/autocomplete";
import {syntaxTree} from "@codemirror/language";
import {pipelineFields,type LoadFields} from "./pipelineFields.ts";
import {scriptDependencies} from "./scriptApis.ts";
import type {Language} from "./scriptEngine.ts";

type Node = ReturnType<typeof syntaxTree>["topNode"];

const globals: Record<Language, string> = {
	javascript: "data return const let function if else for of true false null undefined Date JSON Object Array Math Number String Boolean Set Map",
	typescript: "data return const let function if else for of true false null undefined Date JSON Object Array Math Number String Boolean Set Map interface type as string number boolean unknown",
	python: "data return for in if else elif def lambda True False None len list dict str int float map filter sorted sum zip enumerate range",
	lua: "data return local function end for in do if then else true false nil pairs ipairs table string tonumber tostring type",
	php: "$data return foreach as if else function fn true false null array_map array_filter array_values array_keys array_column array_reduce count json_encode json_decode",
	ruby: "data return def end do if else unless true false nil map select reject filter reduce each keys values to_h to_a"
};

const builtins: Record<string, string> = {
	decimal: "gte lte abs round toString toNumber",
	Date: "now parse UTC",
	Object: "entries keys values fromEntries assign hasOwn",
	Array: "isArray from of",
	Math: "round floor ceil min max abs trunc pow sqrt",
	array: "map flatMap filter find findIndex forEach reduce some every includes indexOf sort slice join push pop shift unshift splice concat flat at reverse",
	string: "split trim replace replaceAll slice substring includes startsWith endsWith toLowerCase toUpperCase indexOf match padStart padEnd",
	number: "toFixed toPrecision toString"
};

function methods(name: string): Completion[] {
	if (!Object.hasOwn(builtins, name)) return [];
	return builtins[name].split(" ").map(label => ({label, type: "method"}));
}

// Follow only JSON members and a few array operations whose result shape is known.
function samples(ctx: CompletionContext, node: Node | null, root: unknown, input?:ReturnType<typeof pipelineFields>, depth = 0): unknown[] {
	if (!node || depth > 32) return [];
	const read = (n: Node) => ctx.state.sliceDoc(n.from, n.to);
	const resolve = (n: Node | null) => samples(ctx, n, root, input, depth + 1);
	if (node.name === "VariableName") {
		const name = read(node);
		for (let scope = node.parent; scope; scope = scope.parent) {
			if (scope.name !== "ArrowFunction" && scope.name !== "FunctionExpression") continue;
			const params = scope.getChild("ParamList")?.getChildren("VariableDefinition") ?? [];
			const index = params.findIndex(param => read(param) === name);
			if (index < 0) continue;
			const target = scope.parent?.prevSibling;
			if (target?.name !== "MemberExpression") return [];
			const method = target.lastChild && read(target.lastChild);
			if (!method || !/^(map|filter|find|findIndex|forEach|some|every|flatMap|reduce|sort)$/.test(method)) return [];
			if (method === "reduce" ? index !== 1 : index > (method === "sort" ? 1 : 0)) return [];
			return resolve(target.firstChild).flatMap(value => Array.isArray(value) ? value.slice(0, 32) : []).slice(0, 32);
		}
		if(input) {
			if(name!==input.variables[0]) return [];
			const rows=input.rows();
			if(depth!==0) return rows;
			const keys=input.added(ctx,node.from);
			return keys.length?[...rows,Object.fromEntries(keys.map(key=>[key,null]))]:rows;
		}
		return name === "data" ? [root] : [];
	}
	if (node.name === "CallExpression" && node.firstChild?.name === "MemberExpression") {
		const target = node.firstChild;
		if (target.lastChild && /^(filter|slice|sort|reverse)$/.test(read(target.lastChild))) {
			return resolve(target.firstChild);
		}
	}
	if (node.name !== "MemberExpression") return [];
	const field = node.getChild("PropertyName") ?? node.getChild("Number") ?? node.getChild("String");
	if (!field) return [];
	const key = field.name === "String" ? read(field).slice(1, -1) : read(field);
	return resolve(node.firstChild).map(value => {
		if (value != null && Object.hasOwn(value, key)) return (value as Record<string, unknown>)[key];
	});
}

function memberOptions(ctx: CompletionContext, member: Node, root: unknown, input?:ReturnType<typeof pipelineFields>) {
	const target = member.firstChild!;
	const options = new Map<string, Completion>();
	if (target.name === "VariableName") {
		const name = ctx.state.sliceDoc(target.from, target.to);
		if (["Object", "Array", "Math", "Date"].includes(name)) return methods(name);
	}
	if (target.name === "CallExpression" && target.firstChild?.name === "VariableName" &&
		ctx.state.sliceDoc(target.firstChild.from, target.firstChild.to) === "decimal") return methods("decimal");
	for (const value of samples(ctx, target, root, input)) {
		if (value == null) continue;
		if (Array.isArray(value) || typeof value !== "object") {
			for (const item of methods(Array.isArray(value) ? "array" : typeof value)) options.set(item.label, item);
			if (Array.isArray(value) || typeof value === "string") options.set("length", {label: "length", type: "property"});
			continue;
		}
		for (const label of Object.keys(value)) {
			if (options.size >= 500) break;
			if (!label) continue;
			const field: Completion = {label, type: "property", detail: "JSON", boost: 10};
			if (!/^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(label)) {
				const dot = member.getChild(".");
				field.apply = (view, _, from, to) => {
					view.dispatch({changes: {from: dot ? dot.from : from, to, insert: "[" + JSON.stringify(label) + "]"}});
				};
			}
			options.set(label, field);
		}
	}
	return Array.from(options.values());
}

// API descriptions and completions share signatures so a language never
// borrows a method from another runtime (e.g. PHP ->add vs Lua :plus).
function apiCompletions(language: Language) {
	const names = new Map<string,Completion>();
	const receivers = new Map<string, Completion[]>();
	for (const {name,apis} of scriptDependencies[language]) {
		for (const [signature,description,example] of apis) {
			const parts = /^(\w+)(\([^)]*\))?(?:(->|\.|:)(\w+))?/.exec(signature)!;
			const [, owner, call, operator, method] = parts;
			const info = description + "\n" + example;
			if (!method) {
				names.set(owner,{label:owner,type:"function",detail:signature,info});
				continue;
			}
			if (!names.has(owner)) names.set(owner,{label:owner,type:"namespace",detail:name});
			const key = owner + (call ? "()" : "") + operator;
			const items = receivers.get(key) ?? [];
			items.push({label:method,type:"method",detail:signature,info});
			receivers.set(key,items);
		}
	}
	if (language === "javascript" || language === "typescript") {
		receivers.get("decimal().")?.push(...methods("decimal"));
	}
	return {names,receivers};
}

function apiMembers(ctx: CompletionContext, from:number, receivers: Map<string,Completion[]>) {
	const before = ctx.state.sliceDoc(Math.max(ctx.state.doc.lineAt(from).from, from - 512), from);
	const match = /(?:^|[^$\w.:>])([a-zA-Z_]\w*)(\([^()]*\))?((?:(?:->|\.|:)\w+\([^()]*\))*)(->|\.|:)$/.exec(before);
	if (!match) return;
	const [,name,called,chain,operator] = match;
	if (name==="dayjs" && chain.startsWith(".unix(")) return receivers.get("dayjs().");
	if (chain && !called) return;
	return receivers.get(name + (called ? "()" : "") + operator);
}

export function scriptCompletion(language: Language, source: string, fields?: readonly {name:string}[], pipeline=false,loadFields?:LoadFields) {
	const input = pipeline ? pipelineFields(language,source,loadFields) : undefined;
	const js = language === "javascript" || language === "typescript";
	const {names, receivers} = apiCompletions(language);
	const words: Completion[] = globals[language].split(" ").filter(label => !names.has(label) && !(input && (label==="data" || label==="$data"))).map(label => ({
		label, type: label === "data" || label === "$data" ? "variable" : "keyword"
	}));
	for(const option of names.values()) words.push(fields?option:{...option,detail:"预置库 · "+option.detail});
	if (input) for(const label of input.variables) words.push({label,type:"variable",detail:"输入变量 · 禁止重新绑定",boost:10});
	if (fields) for (const name of ["raw","row","rawRow","column","index","columnType"]) {
		words.push({label:language === "php" ? "$"+name : name,type:"variable"});
	}
	let parsed = false;
	let root: unknown;
	return (ctx: CompletionContext) => {
		const token = syntaxTree(ctx.state).resolveInner(ctx.pos, -1);
		const direct = input?.members(ctx);
		if (direct) return direct;
		if (/comment|string/i.test(token.name)) return null;
		const word = ctx.matchBefore(/[$_\p{ID_Continue}]+/u);
		const from = word?.from ?? ctx.pos;
		if (fields && /(?:^|\W)(?:\$?row|\$?rawRow)(?:\.|\?\.|->)$/.test(ctx.state.sliceDoc(Math.max(0,from-20),from))) {
			return {from,options:fields.map(({name}) => ({label:name,type:"property"}))};
		}
		const suggestions = apiMembers(ctx, from, receivers);
		if (suggestions) return {from, options:suggestions};
		if (js && token.parent?.name === "MemberExpression" && [".", "?.", "PropertyName"].includes(token.name)) {
			if (!parsed && !input) {
				parsed = true;
				try {
					root = JSON.parse(source);
					if (fields && Array.isArray(root)) {
						root = root.find(value => value !== null);
						if (typeof root === "string" && /^[\[{]/.test(root)) root = JSON.parse(root);
					}
				} catch { /* Keep language completions for incomplete JSON. */ }
			}
			const options = memberOptions(ctx, token.parent, root, input);
			return options.length ? {from, options} : null;
		}
		return word || ctx.explicit ? {from, options: words} : null;
	};
}
