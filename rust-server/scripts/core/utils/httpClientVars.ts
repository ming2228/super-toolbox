import {stringifyExact} from "../../../../shared/precision.js";
import {
	decryptStoredVar,
	listEnvVarKeys,
	readCollectionVarRecords,
	readEnvVarDefaults,
	readEnvVarRecords
} from "./httpClientStore.js";
import {readVariable} from "../../../../shared/httpClientLoopValues.js";

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode, variableError: true});
}

const TEMPLATE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

function expandTemplates(input: string, layers: Record<string, string>[], stack: string[]): string {
	const re = new RegExp(TEMPLATE_RE.source, TEMPLATE_RE.flags);
	return input.replace(re, (_match, rawName: string) => {
		const name = String(rawName).trim();
		let from = -1;
		let raw = "";
		for (let i = 0; i < layers.length; i++) {
			if (Object.prototype.hasOwnProperty.call(layers[i], name)) {
				from = i;
				const value = readVariable(name, layers[i]!);
				raw = typeof value === "string" ? value : stringifyExact(value)!;
				break;
			}
		}
		if (from < 0) {
			const root = name.split(/[.[]/, 1)[0]!;
			for (let i = 0; i < layers.length; i++) {
				if (!Object.prototype.hasOwnProperty.call(layers[i], root)) continue;
				const value = readVariable(name, layers[i]!);
				from = i;
				raw = typeof value === "string" ? value : stringifyExact(value)!;
				break;
			}
		}
		if (from < 0) {
			let extra = "";
			try {
				const envKeys = listEnvVarKeys();
				if (envKeys.includes(name) || envKeys.includes(name.split(/[.[]/, 1)[0]!)) {
					extra = "。这是环境变量，请先在顶部选择环境";
				}
			} catch {
				/* vault / db unavailable during lookup */
			}
			throw httpError(400, `未定义的变量 ${name}${extra}`);
		}
		if (stack.includes(name)) {
			throw httpError(400, `变量循环引用 ${[...stack, name].join(" -> ")}`);
		}
		return expandTemplates(raw, layers.slice(from), [...stack, name]);
	});
}

function expandMap(own: Record<string, string>, lower: Record<string, string> = {}): Record<string, string> {
	const out: Record<string, string> = {};
	const layers = Object.keys(lower).length ? [own, lower] : [own];
	for (const [key, value] of Object.entries(own)) {
		out[key] = expandTemplates(value, layers, [key]);
	}
	return out;
}

export function resolveEnvVars(environmentId: string | null): Record<string, string> {
	const envRaw: Record<string, string> = {};
	const defaults = readEnvVarDefaults();
	const hasEnv = environmentId != null && environmentId !== "";
	for (const [key, value] of Object.entries(defaults)) {
		if (hasEnv || value !== "") envRaw[key] = value;
	}
	if (hasEnv) {
		for (const row of readEnvVarRecords(environmentId)) {
			const value = decryptStoredVar(row);
			if (value !== "") envRaw[row.key] = value;
			else if (!(row.key in envRaw)) envRaw[row.key] = "";
		}
	}
	return expandMap(envRaw);
}

export function resolveCollectionVars(
	collectionId: string,
	environmentId: string | null
): Record<string, string> {
	const envExpanded = resolveEnvVars(environmentId);
	const colRaw: Record<string, string> = {};
	for (const row of readCollectionVarRecords(collectionId)) {
		colRaw[row.key] = decryptStoredVar(row);
	}
	return expandMap(colRaw, envExpanded);
}

export function resolveMergedVars(
	collectionId: string,
	environmentId: string | null
): Record<string, string> {
	const envExpanded = resolveEnvVars(environmentId);
	return {...envExpanded, ...resolveCollectionVars(collectionId, environmentId)};
}

export function listTemplateNames(text: string): string[] {
	if (!text) return [];
	const names: string[] = [];
	const re = new RegExp(TEMPLATE_RE.source, TEMPLATE_RE.flags);
	let match: RegExpExecArray | null;
	while ((match = re.exec(text))) {
		const name = String(match[1] ?? "").trim();
		if (name) names.push(name);
	}
	return names;
}

/** Env var names reached from request texts via collection var indirection. */
export function referencedEnvVarNames(collectionId: string, texts: string[]): string[] {
	const envKeys = new Set(listEnvVarKeys());
	const colRaw: Record<string, string> = {};
	for (const row of readCollectionVarRecords(collectionId)) {
		colRaw[row.key] = decryptStoredVar(row);
	}
	const seen = new Set<string>();
	const envUsed = new Set<string>();
	const queue = texts.flatMap((text) => listTemplateNames(text));
	while (queue.length) {
		const name = queue.pop()!;
		if (seen.has(name)) continue;
		seen.add(name);
		if (envKeys.has(name)) envUsed.add(name);
		const colVal = colRaw[name];
		if (colVal != null) queue.push(...listTemplateNames(colVal));
	}
	return [...envUsed].sort();
}

export function interpolateTemplates(input: string, vars: Record<string, string>): string {
	return expandTemplates(input, [vars], []);
}
