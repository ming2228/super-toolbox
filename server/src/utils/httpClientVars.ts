import {
	decryptStoredVar,
	readCollectionVarRecords,
	readEnvVarRecords
} from "./httpClientStore.js";

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

export function resolveMergedVars(
	collectionId: string,
	environmentId: string | null
): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const row of readCollectionVarRecords(collectionId)) {
		merged[row.key] = decryptStoredVar(row);
	}
	if (environmentId != null && environmentId !== "") {
		for (const row of readEnvVarRecords(environmentId)) {
			merged[row.key] = decryptStoredVar(row);
		}
	}
	return merged;
}

const TEMPLATE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

export function interpolateTemplates(input: string, vars: Record<string, string>): string {
	return input.replace(TEMPLATE_RE, (_match, rawName: string) => {
		const name = String(rawName).trim();
		if (!(name in vars)) {
			throw httpError(400, `未定义的变量 ${name}`);
		}
		return vars[name];
	});
}
