import {resolveCollectionVars, resolveEnvVars} from "./httpClientVars.js";

export type LoadtestPools = {
	env: Record<string, string>;
	collections: Map<string, Record<string, string>>;
};

export function seedLoadtestPools(
	environmentId: string | null,
	collectionIds: string[]
): LoadtestPools {
	const env = resolveEnvVars(environmentId);
	const collections = new Map<string, Record<string, string>>();
	for (const id of collectionIds) {
		if (!id || collections.has(id)) continue;
		collections.set(id, resolveCollectionVars(id, environmentId));
	}
	return {env, collections};
}

export function materializeVars(
	pools: LoadtestPools,
	collectionId: string | null,
	temp: Record<string, string>
): Record<string, string> {
	const vars: Record<string, string> = {...pools.env};
	if (collectionId) {
		const col = pools.collections.get(collectionId);
		if (col) Object.assign(vars, col);
	}
	Object.assign(vars, temp);
	return vars;
}

export function commitScopedWrites(opts: {
	pools: LoadtestPools;
	collectionId: string | null;
	temp: Record<string, string>;
	before: Record<string, string>;
	runtime: {
		vars: Record<string, string>;
		tempKeys: Set<string>;
		envKeys: Set<string>;
		collectionKeys: Set<string>;
	};
}): void {
	const {pools, collectionId, temp, before, runtime} = opts;
	for (const key of runtime.tempKeys) {
		if (key in runtime.vars) temp[key] = runtime.vars[key]!;
	}
	if (collectionId) {
		let col = pools.collections.get(collectionId);
		if (!col) {
			col = {};
			pools.collections.set(collectionId, col);
		}
		for (const key of runtime.collectionKeys) {
			if (runtime.tempKeys.has(key)) continue;
			if (!(key in runtime.vars)) continue;
			const value = runtime.vars[key]!;
			if (!(key in col) || before[key] !== value) col[key] = value;
		}
	}
	for (const key of runtime.envKeys) {
		if (runtime.tempKeys.has(key)) continue;
		if (runtime.collectionKeys.has(key)) continue;
		if (key in runtime.vars) pools.env[key] = runtime.vars[key]!;
	}
	for (const [key, value] of Object.entries(runtime.vars)) {
		if (runtime.tempKeys.has(key) || runtime.collectionKeys.has(key)) continue;
		if (before[key] !== value) pools.env[key] = value;
	}
}
