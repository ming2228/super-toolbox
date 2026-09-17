import type {RedisBatchWrite} from "./redisBatchValidate.ts";

const JSON_WRITE_TYPES = new Set(["hash", "list", "set", "zset"]);

export type RedisBatchWriteRowInput = {
	key: string;
	type: RedisTool.KeyType;
	value: string;
	ttl?: number;
};

export function isBlankRedisBatchWriteRow(row: RedisBatchWriteRowInput): boolean {
	return !row.key.trim() && !row.value.trim() && row.ttl === undefined;
}

export function omitBlankRedisBatchWriteRows(rows: RedisBatchWriteRowInput[]): RedisBatchWriteRowInput[] {
	return rows.filter((row) => !isBlankRedisBatchWriteRow(row));
}

export function countMismatchesForTarget(
	mismatches: RedisTool.RedisBatchMismatch[],
	connectionId: string,
	db: number
): number {
	return mismatches.filter((m) => m.connectionId === connectionId && m.db === db).length;
}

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

/** 输入框里已填写但未回车确认的 key，执行时仍应算进删除列表。 */
export function commitRedisBatchDeleteDraft(deletes: string[], draft: string): string[] {
	const key = draft.trim();
	if (!key) return deletes;
	return mergeRedisBatchDeletes(deletes, [key]);
}

export function parseRedisBatchWriteRows(
	rows: RedisBatchWriteRowInput[]
): {ok: true; writes: RedisBatchWrite[]} | {ok: false} {
	const writes: RedisBatchWrite[] = [];
	for (const row of omitBlankRedisBatchWriteRows(rows)) {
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
