export const ADD_ENVIRONMENT_VALUE = "__add_environment__";

export type EnvVarMatrixRow = {
	uid: string;
	key: string;
	defaultValue: string;
	values: Record<string, string>;
};

export type EnvVarMatrixEnv = {
	id: string;
	values: Record<string, string>;
};

export function rowsFromMatrix(
	keys: string[],
	environments: EnvVarMatrixEnv[],
	defaults: Record<string, string> = {},
	uidPrefix = "k"
): EnvVarMatrixRow[] {
	return keys.map((key, i) => ({
		uid: `${uidPrefix}-${i}`,
		key,
		defaultValue: defaults[key] ?? "",
		values: Object.fromEntries(environments.map((e) => [e.id, e.values[key] ?? ""]))
	}));
}

export function emptyValues(envIds: string[]): Record<string, string> {
	return Object.fromEntries(envIds.map((id) => [id, ""]));
}

export function payloadFromRows(
	rows: EnvVarMatrixRow[]
): {key: string; defaultValue: string; values: Record<string, string>}[] {
	return rows
		.filter((r) => r.key.trim())
		.map((r) => ({
			key: r.key.trim(),
			defaultValue: r.defaultValue,
			values: r.values
		}));
}

export function findDuplicateKeys(rows: {key: string}[]): string | null {
	const seen = new Set<string>();
	for (const r of rows) {
		const k = r.key.trim();
		if (!k) continue;
		if (seen.has(k)) return k;
		seen.add(k);
	}
	return null;
}

export function createEnvInitialRows(
	keys: string[],
	existingValues?: Record<string, string>
): {key: string; value: string}[] {
	return keys.map((key) => ({key, value: existingValues?.[key] ?? ""}));
}

export function envValuePlaceholder(defaultValue: string): string {
	return defaultValue !== "" ? defaultValue : "空字符串";
}
