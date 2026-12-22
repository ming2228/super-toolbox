export const ADD_ENVIRONMENT_VALUE = "__add_environment__";

export type EnvVarMatrixRow = {
	uid: string;
	baseValues?: Record<string, string>;
	hidden?: Record<string, boolean>;
	overridden?: Record<string, boolean>;
	key: string;
	defaultValue: string;
	values: Record<string, string>;
};

export type EnvVarMatrixEnv = {
	baseValues?: Record<string, string>;
	hiddenKeys?: string[];
	overrideKeys?: string[];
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
		values: Object.fromEntries(environments.map((e) => [e.id, e.values[key] ?? ""])),
		baseValues: Object.fromEntries(environments.flatMap((e) =>
			e.baseValues && Object.hasOwn(e.baseValues, key) ? [[e.id, e.baseValues[key]]] : []
		)),
		hidden: Object.fromEntries(environments.map((e) => [e.id, e.hiddenKeys?.includes(key) ?? false])),
		overridden: Object.fromEntries(environments.map((e) => [e.id, e.overrideKeys?.includes(key) ?? false]))
	}));
}

export function emptyValues(envIds: string[]): Record<string, string> {
	return Object.fromEntries(envIds.map((id) => [id, ""]));
}

export function payloadFromRows(
	rows: EnvVarMatrixRow[]
): Omit<EnvVarMatrixRow, "uid" | "baseValues">[] {
	return rows
		.filter((r) => r.key.trim())
		.map((r) => ({
			key: r.key.trim(),
			defaultValue: r.defaultValue,
			values: r.values,
			...(r.hidden && {hidden: r.hidden}),
			...(r.overridden && {overridden: r.overridden})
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
