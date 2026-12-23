import type {HttpBodyMode, HttpFormItem} from "./httpClientTypes.js";
import {mockThenInterpolate, applyMockJs} from "./httpClientMockJs.js";
import {hasJsonVariables, interpolateJsonTemplate} from "../../../../shared/httpClientLoopValues.js";

export type ScriptHeader = {key: string; value: string; disabled?: boolean};
export type ScriptFormItem = {id?: string; key: string; value: string; type?: "text" | "file"; disabled?: boolean};
export type ScriptBody = {
	mode: "none" | "raw" | "formdata" | "urlencoded";
	raw?: string;
	formdata?: ScriptFormItem[];
	urlencoded?: ScriptFormItem[];
	options?: {raw: {language: "json"}};
};
type BodyInput = {bodyMode: HttpBodyMode; bodyText: string; formItems?: HttpFormItem[]};
const formValues = new WeakMap<ScriptFormItem, {value: string; prepared: boolean}>();

function scriptFormItem(item: ScriptFormItem, vars: Record<string, string>, value: string, prepared: boolean): ScriptFormItem {
	const descriptors = Object.getOwnPropertyDescriptors(item);
	delete (descriptors as Record<string, PropertyDescriptor>).value;
	const result = Object.defineProperties({}, descriptors) as ScriptFormItem;
	const state = {value, prepared};
	formValues.set(result, state);
	Object.defineProperty(result, "value", {
		enumerable: true, configurable: true,
		get: () => {
			if (!state.prepared && !result.disabled && result.key && result.type !== "file") {
				state.value = mockThenInterpolate(state.value, vars);state.prepared = true;
			}
			return state.value;
		},
		set: (next: string) => {state.value = String(next);state.prepared = true;}
	});
	return result;
}

/** Retain deferred original form templates across scripts without re-rendering script writes. */
export function cloneScriptBody(body: ScriptBody, vars: Record<string, string>): ScriptBody {
	const cloneItem = (item: ScriptFormItem) => {
		const state = formValues.get(item);
		return scriptFormItem(item, vars, state?.value ?? item.value, state?.prepared ?? true);
	};
	return {...body, options: body.options ? structuredClone(body.options) : undefined,
		...(body.formdata ? {formdata: body.formdata.map(cloneItem)} : {}),
		...(body.urlencoded ? {urlencoded: body.urlencoded.map(cloneItem)} : {})};
}

/** Resolve only when a script reads the body, after its preceding variable writes. */
export function prepareScriptBody(input: BodyInput, vars: Record<string, string>): ScriptBody {
	if (input.bodyMode === "none") return {mode: "none"};
	if (input.bodyMode === "multipart" || input.bodyMode === "urlencoded") {
		const mode = input.bodyMode === "multipart" ? "formdata" : "urlencoded";
		return {mode, [mode]: (input.formItems ?? []).map(item => scriptFormItem({
			id: item.id, key: item.key, type: item.kind, disabled: item.enabled === false,
			value: item.value
		}, vars, item.value, item.kind === "file"))};
	}
	return {
		mode: "raw",
		raw: input.bodyMode === "json" && hasJsonVariables(vars)
			? interpolateJsonTemplate(input.bodyText, vars, applyMockJs)
			: mockThenInterpolate(input.bodyText, vars),
		...(input.bodyMode === "json" ? {options: {raw: {language: "json" as const}}} : {})
	};
}

export function applyScriptBody(input: BodyInput, body: ScriptBody): BodyInput {
	if (body.mode === "none") return {...input, bodyMode: "none", bodyText: ""};
	if (body.mode === "raw") return {...input, bodyMode: input.bodyMode === "json" || body.options?.raw.language === "json" ? "json" : "raw", bodyText: String(body.raw ?? "")};
	if (body.mode !== "formdata" && body.mode !== "urlencoded") throw new Error("不支持的脚本请求体模式");
	const items = body.mode === "formdata" ? body.formdata : body.urlencoded;
	return {...input, bodyMode: body.mode === "formdata" ? "multipart" : "urlencoded", bodyText: "", formItems: (items ?? []).map((item, i) => ({
		id: item.id ?? `script-form-${i}`, key: String(item.key ?? ""), value: String(item.value ?? ""),
		kind: item.type === "file" ? "file" : "text", enabled: item.disabled !== true
	}))};
}

/** HeaderList entries stay live; dictionary access remains compatible with older scripts. */
export function createScriptHeaders(headers: Record<string, string>, original?: ScriptHeader[]) {
	const items: ScriptHeader[] = (original ?? []).map(item => ({...item}));
	for (const item of items) {
		if (!item.disabled && !Object.keys(headers).some(key => key.toLowerCase() === item.key.toLowerCase())) item.disabled = true;
	}
	const find = (key: string, enabledOnly = false) => [...items].reverse().find(item => (!enabledOnly || !item.disabled) && item.key.toLowerCase() === key.toLowerCase());
	for (const [key, value] of Object.entries(headers)) {
		const found = find(key);
		if (found) {found.value = value; found.disabled = false;}
		else items.push({key, value});
	}
	const methods: Record<string, unknown> = {
		all: () => items,
		add: (item: ScriptHeader) => {items.push({key: String(item.key), value: String(item.value ?? ""), disabled: item.disabled === true});}
	};
	const isMethod = (key: PropertyKey): key is string => key === "all" || key === "add";
	const facade = new Proxy({} as Record<string, unknown>, {
		get: (_target, key) => {
			if (isMethod(key)) return methods[key];
			if (typeof key !== "string") return undefined;
			const found = find(key, true);
			return found ? found.value : Reflect.get(Object.prototype, key);
		},
		set: (_target, key, value) => {
			if (typeof key !== "string") return false;
			const found = find(key);
			if (found) {found.value = String(value); found.disabled = false;}
			else items.push({key, value: String(value)});
			return true;
		},
		deleteProperty: (_target, key) => {if (typeof key === "string") for (const item of items) if (item.key.toLowerCase() === key.toLowerCase()) item.disabled = true; return true;},
		has: (_target, key) => isMethod(key) || (typeof key === "string" && !!find(key, true)) || Reflect.has(Object.prototype, key),
		ownKeys: () => [...new Set([...Object.keys(methods), ...items.filter(item => !item.disabled && item.key).map(item => item.key)])],
		getOwnPropertyDescriptor: (_target, key) => {
			if (isMethod(key)) return {value: methods[key], enumerable: false, configurable: true};
			const found = typeof key === "string" ? find(key, true) : undefined;
			return found ? {value: found.value, enumerable: true, configurable: true, writable: true} : undefined;
		}
	});
	return {facade, items};
}
