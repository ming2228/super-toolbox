import type {RedisBatchWrite} from "./redisBatchValidate.ts";

const JSON_WRITE_TYPES = new Set(["hash", "list", "set", "zset"]);

export type RedisBatchWriteRowInput = {
	key: string;
	type: RedisTool.KeyType;
	value: string;
	ttl?: number;
};

export function mergeRedisBatchDeletes(existing: string[], incoming: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const key of [...existing, ...incoming]) {
		if (!key || seen.has(key)) continue;
		seen.add(key);
		out.push(key);
	}
	return out;
}

export function parseRedisBatchWriteRows(
	rows: RedisBatchWriteRowInput[]
): {ok: true; writes: RedisBatchWrite[]} | {ok: false} {
	const writes: RedisBatchWrite[] = [];
	for (const row of rows) {
		let value: unknown = row.value;
		if (JSON_WRITE_TYPES.has(row.type)) {
			try {
				value = JSON.parse(row.value);
			} catch {
				return {ok: false};
			}
		}
		const write: RedisBatchWrite = {key: row.key, type: row.type, value};
		if (row.ttl !== undefined) write.ttl = row.ttl;
		writes.push(write);
	}
	return {ok: true, writes};
}

export function mapMismatchesToForceItems(
	mismatches: RedisTool.RedisBatchMismatch[],
	writes: RedisBatchWrite[]
): RedisTool.RedisBatchForceItem[] {
	return mismatches.flatMap((m) => {
		const write = writes.find((w) => w.key === m.key);
		if (!write) return [];
		return [{connectionId: m.connectionId, db: m.db, write}];
	});
}
