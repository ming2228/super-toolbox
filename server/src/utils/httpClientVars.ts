import {
	decryptStoredVar,
	readCollectionVarRecords,
	readEnvVarDefaults,
	readEnvVarRecords
} from "./httpClientStore.js";

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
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
				raw = layers[i]![name] ?? "";
				break;
			}
		}
		if (from < 0) {
			throw httpError(400, `未定义的变量 ${name}`);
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

export function resolveMergedVars(
	collectionId: string,
	environmentId: string | null
): Record<string, string> {
	const envRaw: Record<string, string> = {};
	if (environmentId != null && environmentId !== "") {
		const defaults = readEnvVarDefaults();
		for (const [key, value] of Object.entries(defaults)) {
			envRaw[key] = value;
		}
		for (const row of readEnvVarRecords(environmentId)) {
			const value = decryptStoredVar(row);
			if (value !== "") envRaw[row.key] = value;
			else if (!(row.key in envRaw)) envRaw[row.key] = "";
		}
	}
	const envExpanded = expandMap(envRaw);
	const colRaw: Record<string, string> = {};
	for (const row of readCollectionVarRecords(collectionId)) {
		colRaw[row.key] = decryptStoredVar(row);
	}
	const colExpanded = expandMap(colRaw, envExpanded);
	return {...envExpanded, ...colExpanded};
}

export function interpolateTemplates(input: string, vars: Record<string, string>): string {
	return expandTemplates(input, [vars], []);
}
