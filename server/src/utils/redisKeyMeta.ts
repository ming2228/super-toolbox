import type {ScanTreeNode} from "./redisKeyTreeScan.js";

export const MEMORY_KEYS_MAX = 50;

const MISSING_META = {keyType: "none", ttl: -2} as const;

function isOkPipelineRow(row: ([Error | null, unknown] | null) | undefined): row is [null, unknown] {
	return row != null && row[0] == null;
}

export function attachScanTreeLeafMeta(
	nodes: ScanTreeNode[],
	meta: Map<string, {keyType: string; ttl: number}>
): ScanTreeNode[] {
	return nodes.map((n) => {
		if (n.type !== "leaf") return n;
		const m = meta.get(n.key);
		return {
			type: "leaf" as const,
			key: n.key,
			keyType: m?.keyType ?? "none",
			ttl: m?.ttl ?? -2
		};
	});
}

export function foldTypeTtlPipeline(
	keys: string[],
	rows: ([Error | null, unknown] | null)[] | null
): Map<string, {keyType: string; ttl: number}> {
	const map = new Map<string, {keyType: string; ttl: number}>();
	for (let i = 0; i < keys.length; i++) {
		const typeRow = rows?.[2 * i];
		const ttlRow = rows?.[2 * i + 1];
		if (!isOkPipelineRow(typeRow) || !isOkPipelineRow(ttlRow)) {
			map.set(keys[i], {...MISSING_META});
			continue;
		}
		map.set(keys[i], {
			keyType: String(typeRow[1]),
			ttl: Number(ttlRow[1])
		});
	}
	return map;
}

export function foldMemoryUsagePipeline(
	keys: string[],
	rows: ([Error | null, unknown] | null)[] | null
): {key: string; bytes: number | null}[] {
	return keys.map((key, i) => {
		const row = rows?.[i];
		if (!isOkPipelineRow(row) || row[1] == null) {
			return {key, bytes: null};
		}
		const n = Number(row[1]);
		return {key, bytes: Number.isFinite(n) ? n : null};
	});
}

export function assertMemoryKeysLimit(keys: string[]): void {
	if (keys.length > MEMORY_KEYS_MAX) {
		throw Object.assign(new Error("单次最多 50 个 key"), {statusCode: 400});
	}
}
