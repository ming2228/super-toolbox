import {vaultDecrypt} from "./vaultCrypto.js";
import {
	readCollectionVarRecords,
	readEnvVarRecords,
	type HttpVarRecord
} from "./httpClientStore.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function plainVarValue(row: HttpVarRecord): string {
	if (!row.isSecret) return row.value;
	requireVaultUnlocked();
	return vaultDecrypt(row.valueEnc, resolveActiveKeyMaterial());
}

export function resolveMergedVars(
	collectionId: string,
	environmentId: string | null
): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const row of readCollectionVarRecords(collectionId)) {
		merged[row.key] = plainVarValue(row);
	}
	if (environmentId != null && environmentId !== "") {
		for (const row of readEnvVarRecords(environmentId)) {
			merged[row.key] = plainVarValue(row);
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
