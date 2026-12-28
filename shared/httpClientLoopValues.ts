import {Decimal, parseExact, stringifyExact} from "./precision.js";
import type {LoopIndexRule, LoopValue, LoopVariable} from "./httpClientLoop.js";

const jsonKeys = new WeakMap<Record<string, string>, Set<string>>();
const forbidden = new Set(["__proto__", "prototype", "constructor"]);
const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function invalid(message: string): never {
	throw Object.assign(new Error(message), {statusCode: 400, variableError: true});
}

/** Marking an empty set also opts this map into the loop's JSON-aware send path. */
export function markJsonVariables(vars: Record<string, string>, keys: Iterable<string>): void {
	let marked = jsonKeys.get(vars);
	if (!marked) jsonKeys.set(vars, marked = new Set());
	for (const key of keys) marked.add(key);
}

// The HTTP worker and the scheduler run in separate JS contexts. Keep the type
// metadata beside the string map when crossing that boundary.
export function jsonVariableKeys(vars: Record<string, string>): string[] {
	return [...(jsonKeys.get(vars) ?? [])];
}

export function replaceJsonVariableKeys(vars: Record<string, string>, keys: string[]): void {
	jsonKeys.set(vars, new Set(keys));
}

export function hasJsonVariables(vars: Record<string, string>): boolean {
	return jsonKeys.has(vars);
}

/** Preserve loop typing when scripts use a transactional copy of the variable map. */
export function copyVariableTypes(source: Record<string, string>, target: Record<string, string>): void {
	const cache = cachedInputs.get(source);
	if (cache) cachedInputs.set(target, cache);
	else cachedInputs.delete(target);
	const marked = jsonKeys.get(source);
	if (marked) jsonKeys.set(target, new Set(marked));
	else jsonKeys.delete(target);
}

/** Replace both the stored value and its current type, retaining the loop context. */
export function writeVariable(vars: Record<string, string>, key: string, value: LoopValue): void {
	if (typeof value === "string") {
		vars[key] = value;
		jsonKeys.get(vars)?.delete(key);
	} else {
		vars[key] = stringifyExact(value)!;
		markJsonVariables(vars, [key]);
	}
}

type PathPart = {property: string} | {index: string};

function parsePath(path: string): PathPart[] {
	const parts: PathPart[] = [];
	let pos = 0;
	function property() {
		const start = pos;
		while (pos < path.length && path[pos] !== "." && path[pos] !== "[") pos++;
		const name = path.slice(start, pos);
		if (!/^[\p{L}\p{N}_$-]+$/u.test(name)) invalid(`非法变量路径 ${path}`);
		if (forbidden.has(name)) invalid(`禁止访问原型路径 ${path}`);
		parts.push({property: name});
	}
	property();
	while (pos < path.length) {
		if (path[pos] === ".") {
			pos++;
			property();
		} else {
			const start = ++pos;
			let depth = 1;
			while (pos < path.length && depth) {
				if (path[pos] === "[") depth++;
				if (path[pos] === "]") depth--;
				if (depth) pos++;
			}
			if (depth) invalid(`非法变量路径 ${path}`);
			const index = path.slice(start, pos).trim();
			if (!index) invalid(`非法数组索引 ${path}`);
			parts.push({index});
			pos++;
			if (pos < path.length && path[pos] !== "." && path[pos] !== "[") invalid(`非法变量路径 ${path}`);
		}
	}
	return parts;
}

// Only the scheduler opts in. Script contexts still parse their own mutable values.
const cachedInputs = new WeakMap<Record<string,string>, Map<string,{raw:string; value:LoopValue}>>();
export function cacheLoopInputs(vars: Record<string,string>, keys: Iterable<string>) {
	const cache = new Map<string,{raw:string; value:LoopValue}>();
	const shared: Record<string,LoopValue> = Object.create(null);
	for (const key of keys) {
		const raw = vars[key];
		if (!raw || raw.length <= 1024) continue;
		const value = exactValue(key, vars);
		cache.set(key, {raw, value});
		shared[key] = value;
	}
	cachedInputs.set(vars, cache);
	return shared;
}

function exactValue(key: string, vars: Record<string, string>): LoopValue {
	const raw = vars[key] ?? "";
	if (!jsonKeys.get(vars)?.has(key)) return raw;
	const cached = cachedInputs.get(vars)?.get(key);
	if (cached && cached.raw === raw) return cached.value;
	try {
		return parseExact(raw) as LoopValue;
	} catch {
		return invalid(`变量 ${key} 的 JSON 值无效`);
	}
}

/** Own properties only; paths never evaluate expressions or invoke user values. */
export function readVariable(path: string, vars: Record<string, string>): LoopValue {
	const name = path.trim();
	if (forbidden.has(name)) invalid(`禁止访问原型路径 ${name}`);
	if (owns(vars, name)) return exactValue(name, vars);
	const parts = parsePath(name);
	const root = (parts[0] as {property: string}).property;
	if (!owns(vars, root)) invalid(`未定义的变量 ${root}（路径 ${name}）`);
	let value = exactValue(root, vars);
	for (const part of parts.slice(1)) {
		if ("index" in part) {
			const rawIndex = /^-?\d+(?:\.\d+)?$/.test(part.index) ? Number(part.index) : readVariable(part.index, vars);
			const index = typeof rawIndex === "number" ? rawIndex : typeof rawIndex === "string" && /^\d+$/.test(rawIndex) ? Number(rawIndex) : NaN;
			if (!Number.isSafeInteger(index) || index < 0) invalid(`数组索引必须是非负整数：${name}（${part.index}）`);
			if (!Array.isArray(value)) invalid(`变量路径不是数组 ${name}`);
			if (index >= value.length) invalid(`数组索引越界 ${name}：${index}，长度 ${value.length}`);
			value = value[index]!;
		} else if (Array.isArray(value) && part.property === "length") {
			value = value.length;
		} else {
			if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Decimal || !owns(value, part.property)) invalid(`变量路径不存在 ${name}`);
			value = value[part.property]!;
		}
	}
	return value;
}

type TemplateSlot = {token: string; path: string; original: string; quoted: boolean};

/** Replace placeholders with collision-free JSON strings before parsing or Mock.js. */
function protectTemplate(text: string): {text: string; slots: TemplateSlot[]} {
	let prefix = "__LOOP_TEMPLATE_SLOT_";
	while (text.includes(prefix)) prefix += "_";
	const slots: TemplateSlot[] = [];
	let result = "";
	let quoted = false;
	let escaped = false;
	for (let pos = 0; pos < text.length; pos++) {
		const char = text[pos]!;
		if (char === "{" && text[pos + 1] === "{" && !escaped) {
			const end = text.indexOf("}}", pos + 2);
			if (end < 0) invalid("JSON 模板占位符未闭合");
			const original = text.slice(pos, end + 2);
			const path = text.slice(pos + 2, end).trim();
			if (!path) invalid("JSON 模板变量名不能为空");
			const token = `${prefix}${slots.length}__`;
			slots.push({token, path, original, quoted});
			result += quoted ? token : JSON.stringify(token);
			pos = end + 1;
			continue;
		}
		result += char;
		if (escaped) escaped = false;
		else if (quoted && char === "\\") escaped = true;
		else if (char === '"') quoted = !quoted;
	}
	return {text: result, slots};
}

function parseJson(text: string): LoopValue {
	try { return parseExact(text) as LoopValue; }
	catch (error) { return invalid(`JSON 模板格式无效：${error instanceof Error ? error.message : String(error)}`); }
}

const valueText = (value: LoopValue): string => typeof value === "string" ? value : stringifyExact(value)!;

export function interpolateJsonTemplate(text: string, vars: Record<string, string>, transformText?: (text: string) => string): string {
	const protectedTemplate = protectTemplate(text);
	parseJson(protectedTemplate.text);
	const input = transformText ? transformText(protectedTemplate.text) : protectedTemplate.text;
	const tree = parseJson(input);
	const byToken = new Map(protectedTemplate.slots.map(slot => [slot.token, slot]));
	const tokenPattern = protectedTemplate.slots.length ? new RegExp(protectedTemplate.slots.map(slot => slot.token).join("|"), "g") : null;
	function substituteString(value: string): string {
		return tokenPattern ? value.replace(tokenPattern, token => valueText(readVariable(byToken.get(token)!.path, vars))) : value;
	}
	function substitute(value: LoopValue): LoopValue {
		if (typeof value === "string") {
			const slot = byToken.get(value);
			return slot && !slot.quoted ? readVariable(slot.path, vars) : substituteString(value);
		}
		if (Array.isArray(value)) return value.map(substitute);
		if (value !== null && typeof value === "object" && !(value instanceof Decimal)) {
			return Object.fromEntries(Object.entries(value).map(([key, nested]) => [substituteString(key), substitute(nested)]));
		}
		return value;
	}
	return stringifyExact(substitute(tree))!;
}

export function formatJsonTemplate(text: string, indent: number): string {
	const protectedTemplate = protectTemplate(text);
	let formatted = stringifyExact(parseJson(protectedTemplate.text), null, indent)!;
	for (const slot of protectedTemplate.slots) {
		formatted = formatted.replace(slot.quoted ? slot.token : JSON.stringify(slot.token), () => slot.original);
	}
	return formatted;
}

function visitVariables(variables: LoopVariable[], visit: (path: string, value: LoopValue) => void): void {
	function walk(path: string, value: LoopValue): void {
		visit(path, value);
		if (Array.isArray(value)) value.forEach((item, index) => walk(`${path}[${index}]`, item));
		else if (value !== null && typeof value === "object" && !(value instanceof Decimal)) {
			for (const [key, nested] of Object.entries(value)) {
				if (!forbidden.has(key) && /^[\p{L}\p{N}_$-]+$/u.test(key)) walk(`${path}.${key}`, nested);
			}
		}
	}
	for (const variable of variables) {
		if (!variable.name.trim()) continue;
		if (variable.valueType === "text") { visit(variable.name, variable.value); continue; }
		try { walk(variable.name, parseExact(variable.value) as LoopValue); }
		catch { /* Incomplete editor drafts should still offer other variables. */ }
	}
}

export function listArrayPaths(variables: LoopVariable[]): string[] {
	const paths = new Set<string>();
	visitVariables(variables, (path, value) => { if (Array.isArray(value)) paths.add(path); });
	return [...paths];
}

export function listLoopVariableHints(variables: LoopVariable[], indexRules: LoopIndexRule[]): string[] {
	const hints = new Set<string>(variables.map(variable => variable.name).filter(Boolean));
	visitVariables(variables, (path, value) => {
		hints.add(path);
		if (Array.isArray(value)) hints.add(`${path}.length`);
	});
	for (const rule of indexRules) if (rule.name.trim()) hints.add(rule.name);
	// Repeating allows nested rules independent of their order in the editor.
	for (let round = 0; round < indexRules.length; round++) {
		for (const rule of indexRules) {
			if (!rule.name.trim()) continue;
			const prefix = `${rule.arrayPath}[`;
			for (const hint of [...hints]) {
				if (!hint.startsWith(prefix)) continue;
				const tail = hint.slice(prefix.length);
				const match = /^\d+\]/.exec(tail);
				if (match) hints.add(`${rule.arrayPath}[${rule.name}]${tail.slice(match[0].length)}`);
			}
		}
	}
	return [...hints];
}
