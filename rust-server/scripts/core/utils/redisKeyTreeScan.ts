import {normalizeScanPattern} from "./redisPattern.js";
import {getBaseRedisConnectionId} from "./redisConnectionScope.js";
import {getRedisAccountForConnect} from "./redisAccountStore.js";
import {attachScanTreeLeafMeta, foldTypeTtlPipeline} from "./redisKeyMeta.js";
import type Redis from "../../storage/redis.js";

export type ScanTreeNode =
	| {type: "folder"; name: string}
	| {type: "leaf"; key: string; keyType?: string; ttl?: number};

export interface ScanTreePageResult {
	nodes: ScanTreeNode[];
	hasMore: boolean;
	consumedKeyCount: number;
}

export interface AggregateOptions {
	prefix: string;
	delimiter: string;
	pageSize: number;
	filterPattern: string;
}

export interface ScanTreeRequest {
	filterPattern?: string;
	prefixPath?: string[];
	cursor?: string;
	pageSize?: number;
}

export interface ScanTreeResponse {
	nodes: ScanTreeNode[];
	cursor: string;
	hasMore: boolean;
}

const GLOB_ESCAPE_RE = /[*?[\]\\]/g;

export function resolveDelimiter(value?: string): string {
	const d = value?.trim();
	return d || ":";
}

export function escapeGlobSegment(segment: string): string {
	return segment.replace(GLOB_ESCAPE_RE, "\\$&");
}

export function buildRawPrefix(pathSegments: string[], delimiter: string): string {
	if (pathSegments.length === 0) return "";
	return pathSegments.join(delimiter) + delimiter;
}

/**
 * SCAN 的 MATCH：根层可按用户过滤；进入子层后必须用「当前前缀*」扫描，
 * 再用 filterPattern 做二次过滤。子层若用全局 *keyword*，绝大多数批次 key 会被
 * startsWith 前缀过滤掉，导致文件夹看似为空（key 并未删除）。
 */
export function buildScanMatchForLayer(
	filterInput: string,
	prefixPath: string[],
	delimiter: string
): string {
	if (prefixPath.length > 0) {
		const escaped = prefixPath.map(escapeGlobSegment).join(delimiter);
		return `${escaped}${delimiter}*`;
	}
	const trimmed = filterInput.trim();
	if (!trimmed) return "*";
	return normalizeScanPattern(trimmed);
}

/** @deprecated alias for tests */
export function buildLayerPrefix(pathSegments: string[], delimiter: string): string {
	return buildRawPrefix(pathSegments, delimiter);
}

export function resolveScanMatchPattern(
	filterInput: string,
	prefixPath: string[],
	delimiter: string
): string {
	return buildScanMatchForLayer(filterInput, prefixPath, delimiter);
}

/** Redis-style glob → regex (no brace expansion) */
export function matchRedisGlob(key: string, pattern: string): boolean {
	const normalized = normalizeScanPattern(pattern.trim() || "*");
	let re = "^";
	for (let i = 0; i < normalized.length; i++) {
		const c = normalized[i];
		if (c === "*") re += ".*";
		else if (c === "?") re += ".";
		else if (c === "[") {
			const end = normalized.indexOf("]", i);
			if (end < 0) re += "\\[";
			else {
				re += normalized.slice(i, end + 1);
				i = end;
			}
		} else {
			re += c.replace(/[\\^$+.|(){}]/g, "\\$&");
		}
	}
	re += "$";
	return new RegExp(re).test(key);
}

function keyPassesFilter(key: string, rawPrefix: string, filterPattern: string): boolean {
	if (rawPrefix && !key.startsWith(rawPrefix)) return false;
	return matchRedisGlob(key, filterPattern);
}

/** 文件夹删除：仅保留位于该文件夹前缀下且符合过滤条件的 key */
export function filterKeysForFolderDelete(
	keys: string[],
	rawPrefix: string,
	filterPattern: string
): string[] {
	return keys.filter((key) => keyPassesFilter(key, rawPrefix, filterPattern));
}

function sortTreeNodes(nodes: ScanTreeNode[]): ScanTreeNode[] {
	const leaves = nodes.filter((n): n is Extract<ScanTreeNode, {type: "leaf"}> => n.type === "leaf");
	const folders = nodes.filter((n): n is Extract<ScanTreeNode, {type: "folder"}> => n.type === "folder");
	leaves.sort((a, b) => a.key.localeCompare(b.key));
	folders.sort((a, b) => a.name.localeCompare(b.name));
	return [...leaves, ...folders];
}

export class TreePageBuilder {
	private folderSeen = new Set<string>();
	private nodes: ScanTreeNode[] = [];
	private consumedKeyCount = 0;

	constructor(
		private rawPrefix: string,
		private delimiter: string,
		private pageSize: number,
		private filterPattern: string
	) {}

	addKey(key: string): boolean {
		if (this.nodes.length >= this.pageSize) return false;
		if (!keyPassesFilter(key, this.rawPrefix, this.filterPattern)) return false;

		const relative = this.rawPrefix ? key.slice(this.rawPrefix.length) : key;
		if (!relative) return false;

		this.consumedKeyCount++;
		const sepIndex = relative.indexOf(this.delimiter);
		if (sepIndex >= 0) {
			const name = relative.slice(0, sepIndex);
			if (!name || this.folderSeen.has(name)) return true;
			this.folderSeen.add(name);
			this.nodes.push({type: "folder", name});
		} else {
			this.nodes.push({type: "leaf", key});
		}
		return true;
	}

	isFull(): boolean {
		return this.nodes.length >= this.pageSize;
	}

	build(): ScanTreePageResult {
		return {
			nodes: sortTreeNodes(this.nodes),
			hasMore: false,
			consumedKeyCount: this.consumedKeyCount
		};
	}

	getConsumedKeyCount(): number {
		return this.consumedKeyCount;
	}
}

/** Batch helper for unit tests */
export function aggregateKeysToTreePage(
	keys: string[],
	options: AggregateOptions
): ScanTreePageResult {
	const builder = new TreePageBuilder(
		options.prefix,
		options.delimiter,
		options.pageSize,
		options.filterPattern
	);
	for (const key of keys) {
		if (builder.isFull()) break;
		builder.addKey(key);
	}
	const built = builder.build();
	return {
		...built,
		hasMore: keys.length > built.consumedKeyCount || builder.isFull()
	};
}

async function attachLeafTypeTtl(
	getClient: (connectionId: string) => Promise<Redis>,
	connectionId: string,
	nodes: ScanTreeNode[]
): Promise<ScanTreeNode[]> {
	const leafKeys = nodes
		.filter((n): n is Extract<ScanTreeNode, {type: "leaf"}> => n.type === "leaf")
		.map((n) => n.key);
	if (!leafKeys.length) {
		return attachScanTreeLeafMeta(nodes, new Map());
	}
	const client = await getClient(connectionId);
	const p = client.pipeline();
	for (const k of leafKeys) {
		p.type(k);
		p.ttl(k);
	}
	const rows = await p.exec();
	return attachScanTreeLeafMeta(nodes, foldTypeTtlPipeline(leafKeys, rows));
}

export async function scanKeyTree(
	getClient: (connectionId: string) => Promise<Redis>,
	connectionId: string,
	body: ScanTreeRequest
): Promise<ScanTreeResponse> {
	const cfg = getRedisAccountForConnect(getBaseRedisConnectionId(connectionId));
	const delimiter = resolveDelimiter(cfg.keyDelimiter);
	const prefixPath = body.prefixPath ?? [];
	const rawPrefix = buildRawPrefix(prefixPath, delimiter);
	const filterInput = body.filterPattern ?? "";
	const matchPattern = buildScanMatchForLayer(filterInput, prefixPath, delimiter);
	const filterPattern = normalizeScanPattern(filterInput.trim() || "*");
	const pageSize = Math.min(200, Math.max(1, body.pageSize ?? 100));

	let cursor = String(body.cursor ?? "0");
	const builder = new TreePageBuilder(rawPrefix, delimiter, pageSize, filterPattern);
	const maxLoops = 500;

	for (let loop = 0; loop < maxLoops; loop++) {
		const client = await getClient(connectionId);
		const [nextCursor, batch] = await client.scan(cursor, "MATCH", matchPattern, "COUNT", 200);
		cursor = String(nextCursor);

		for (const key of batch) {
			builder.addKey(key);
			if (builder.isFull()) {
				return {
					nodes: await attachLeafTypeTtl(getClient, connectionId, builder.build().nodes),
					cursor,
					hasMore: cursor !== "0"
				};
			}
		}

		if (cursor === "0") break;
	}

	return {
		nodes: await attachLeafTypeTtl(getClient, connectionId, builder.build().nodes),
		cursor: "0",
		hasMore: false
	};
}
