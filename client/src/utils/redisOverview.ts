export type RedisOverviewKeyspace = {
	keyspaceAvailable?: boolean;
	databases: number | null;
	keyspace: {db: number; keys: number; expires: number}[];
};

export function buildDbSelectOptions(
	overview: RedisOverviewKeyspace,
	selectedDb: number
): {value: number; label: string}[] {
	const countByDb = new Map(overview.keyspace.map((r) => [r.db, r.keys]));
	let dbs: number[];
	if (overview.databases != null && overview.databases > 0) {
		dbs = Array.from({length: overview.databases}, (_, i) => i);
	} else {
		dbs = [...new Set([0, ...overview.keyspace.map((r) => r.db), selectedDb])].sort((a, b) => a - b);
	}
	return dbs.map((db) => {
		const keys = countByDb.get(db) ?? (overview.keyspaceAvailable === false ? null : 0);
		return {value: db, label: `${db}（${keys?.toLocaleString("en-US") ?? "—"}）`};
	});
}

export function hitRateText(hits: number | null, misses: number | null): string {
	if (hits == null || misses == null) return "—";
	const total = hits + misses;
	if (total === 0) return "—";
	return `${Math.round((100 * hits) / total)}%`;
}
