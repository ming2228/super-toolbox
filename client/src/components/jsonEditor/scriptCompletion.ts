import type {Completion, CompletionContext} from "@codemirror/autocomplete";
import {syntaxTree} from "@codemirror/language";
import type {Language} from "./scriptEngine.ts";

type Node = ReturnType<typeof syntaxTree>["topNode"];

const globals: Record<Language, string> = {
	javascript: "data return const let function if else for of true false null undefined JSON Object Array Math Number String Boolean Set Map",
	typescript: "data return const let function if else for of true false null undefined JSON Object Array Math Number String Boolean Set Map interface type as string number boolean unknown",
	python: "data return for in if else elif def lambda True False None len list dict str int float map filter sorted sum zip enumerate range",
	lua: "data return local function end for in do if then else true false nil pairs ipairs table string tonumber tostring type",
	php: "$data return foreach as if else function fn true false null array_map array_filter array_values array_keys array_column array_reduce count json_encode json_decode",
	ruby: "data return def end do if else unless true false nil map select reject filter reduce each keys values to_h to_a"
};

const builtins: Record<string, string> = {
	JSON: "parse stringify",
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
function samples(ctx: CompletionContext, node: Node | null, root: unknown, depth = 0): unknown[] {
	if (!node || depth > 32) return [];
	const read = (n: Node) => ctx.state.sliceDoc(n.from, n.to);
	const resolve = (n: Node | null) => samples(ctx, n, root, depth + 1);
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

function memberOptions(ctx: CompletionContext, member: Node, root: unknown) {
	const target = member.firstChild!;
	const options = new Map<string, Completion>();
	if (target.name === "VariableName") {
		const name = ctx.state.sliceDoc(target.from, target.to);
		if (["JSON", "Object", "Array", "Math"].includes(name)) return methods(name);
	}
	for (const value of samples(ctx, target, root)) {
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

export function scriptCompletion(language: Language, source: string) {
	const js = language === "javascript" || language === "typescript";
	const words = globals[language].split(" ").map(label => ({
		label, type: label === "data" || label === "$data" ? "variable" : "keyword"
	}));
	let parsed = false;
	let root: unknown;
	return (ctx: CompletionContext) => {
		const token = syntaxTree(ctx.state).resolveInner(ctx.pos, -1);
		if (/Comment|String/.test(token.name)) return null;
		const word = ctx.matchBefore(/[$_\p{ID_Continue}]+/u);
		const from = word?.from ?? ctx.pos;
		if (js && token.parent?.name === "MemberExpression" && [".", "?.", "PropertyName"].includes(token.name)) {
			if (!parsed) {
				parsed = true;
				try { root = JSON.parse(source); } catch { /* Keep language completions for incomplete JSON. */ }
			}
			const options = memberOptions(ctx, token.parent, root);
			return options.length ? {from, options} : null;
		}
		return word || ctx.explicit ? {from, options: words} : null;
	};
}
