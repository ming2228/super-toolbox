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
		return escapeGlobSegment(buildRawPrefix(prefixPath, delimiter)) + "*";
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

// Redis matches bytes. Keep ASCII metacharacters readable and represent each
// non-ASCII UTF-8 byte by one code unit, including in bracket expressions.
function byteString(value: string): string {
	if (!/[^\x00-\x7f]/.test(value)) return value;
	return encodeURIComponent(value).replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex,16)));
}

function matchClass(glob: string, start: number, byte: string): number {
	const negate = glob[start] === "^";
	let i = start + Number(negate);
	let hit = false;
	while (i < glob.length && glob[i] !== "]") {
		if (glob[i] === "\\" && i + 1 < glob.length) {
			if (glob[i + 1] === byte) hit = true;
			i += 2;
		} else if (glob[i + 1] === "-" && i + 2 < glob.length) {
			// Redis accepts reversed ranges and compares signed char values.
			const from = glob.charCodeAt(i) << 24;
			const to = glob.charCodeAt(i + 2) << 24;
			const value = byte.charCodeAt(0) << 24;
			if (value >= Math.min(from, to) && value <= Math.max(from, to)) hit = true;
			i += 3;
		} else {
			if (glob[i] === byte) hit = true;
			i++;
		}
	}
	return hit !== negate ? Math.min(i + 1, glob.length) : -1;
}

export function matchRedisGlob(key: string, pattern: string): boolean {
	const glob = byteString(normalizeScanPattern(pattern));
	if (glob === "*") return true;
	const bytes = byteString(key);
	// Retry only the latest star, without recursive or regex backtracking.
	let i = 0, p = 0, star = -1, retry = 0;
	while (i < bytes.length) {
		if (glob[p] === "*") {
			star = ++p;
			retry = i;
			continue;
		}
		let next = -1;
		if (glob[p] === "[") next = matchClass(glob, p + 1, bytes[i]);
		else if (glob[p] === "?") next = p + 1;
		else {
			const literal = glob[p] === "\\" && p + 1 < glob.length ? p + 1 : p;
			if (glob[literal] === bytes[i]) next = literal + 1;
		}
		if (next >= 0) {
			p = next;
			i++;
		} else if (star >= 0) {
			p = star;
			i = ++retry;
		} else return false;
	}
	while (glob[p] === "*") p++;
	return p === glob.length;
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

	addKey(key: string, replay = false): boolean {
		if (this.nodes.length >= this.pageSize) return false;
		if (!keyPassesFilter(key, this.rawPrefix, this.filterPattern)) return false;

		const relative = this.rawPrefix ? key.slice(this.rawPrefix.length) : key;
		if (!relative) return false;

		if (!replay) this.consumedKeyCount++;
		const sepIndex = relative.indexOf(this.delimiter);
		if (sepIndex >= 0) {
			const name = relative.slice(0, sepIndex);
			if (!name || this.folderSeen.has(name)) return true;
			this.folderSeen.add(name);
			if (!replay) this.nodes.push({type: "folder", name});
		} else if (!replay) {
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

	const builder = new TreePageBuilder(rawPrefix, delimiter, pageSize, filterPattern);
	const client = await getClient(connectionId);
	const cursor = await fillTreePage(builder, String(body.cursor ?? "0"),
		start => client.scanForDelete(start, "MATCH", matchPattern, "COUNT", 500));

	return {
		nodes: await attachLeafTypeTtl(getClient, connectionId, builder.build().nodes),
		cursor,
		hasMore: cursor !== "0"
	};
}

// Match the Rust scan-tree cursor format. Redis COUNT is only a hint, so a
// page can end inside a batch even when SCAN has already returned cursor 0.
export async function fillTreePage(
	builder: TreePageBuilder,
	token: string,
	scan: (cursor: string) => Promise<[string, string[]]>
): Promise<string> {
	if (!/^\d+(?::\d+)?$/.test(token)) throw Object.assign(new Error("无效的游标"), {statusCode:400});
	const [start, offset = "0"] = token.split(":");
	let cursor = start;
	let skip = Number(offset);
	for (let loop = 0; loop < 500; loop++) {
		const [next, batch] = await scan(cursor);
		for (let i = 0; i < batch.length; i++) {
			// Replay earlier folder names so they cannot occupy another slot.
			builder.addKey(batch[i], i < skip);
			if (builder.isFull() && i + 1 < batch.length) return `${cursor}:${i + 1}`;
		}
		cursor = next;
		skip = 0;
		if (cursor === "0" || builder.isFull()) break;
	}
	return cursor;
}
