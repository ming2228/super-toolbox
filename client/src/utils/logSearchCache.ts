/// <reference lib="dom.asynciterable" />
import type {LogQuery} from "./logAnalyzer";

export type LogCacheDirectory = {
	values(): AsyncIterable<Pick<FileSystemHandle, "name" | "kind">>;
	removeEntry(name: string): Promise<void>;
	getDirectoryHandle(name: string, options?: {create?: boolean}): Promise<LogCacheDirectory>;
	getFileHandle(name: string, options?: {create?: boolean}): Promise<{
		getFile(): Promise<Blob>;
		createWritable(): Promise<{
			write(data: Blob): Promise<void>;
			close(): Promise<void>;
			abort(): Promise<void>;
		}>;
	}>;
};

export type LogHits = {count: number; runs: number[]};
type CacheIndexEntry = {query: LogQuery; count: number; offset: number; size: number};
type CacheIndex = {entries: CacheIndexEntry[]; payload: Blob};
const INDEX_END = ',"searches":[';
const ROW_SEPARATOR = ",\n";
const CACHE_END = "\n]}\n";
const HEADER_CHUNK_BYTES = 16 * 1024;
const CACHE_JSON_NAME = /^[a-f0-9]{32}\.json$/;
const CACHE_ACCESS_LOCK = "super-toolbox:log-search:directory-access";

function sameQuery(a: LogQuery, b: LogQuery) {
	return a.text === b.text && a.regex === b.regex && a.caseSensitive === b.caseSensitive;
}

function validIndex(value: unknown): value is {version: 1; index: CacheIndexEntry[]} {
	if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1
		|| !("index" in value) || !Array.isArray(value.index)) return false;
	let nextOffset = 0;
	for (const entry of value.index as CacheIndexEntry[]) {
		if (!entry?.query || typeof entry.query.text !== "string"
			|| typeof entry.query.regex !== "boolean" || typeof entry.query.caseSensitive !== "boolean"
			|| !Number.isSafeInteger(entry.count) || entry.count < 0
			|| entry.offset !== nextOffset || !Number.isSafeInteger(entry.size) || entry.size <= 0) return false;
		nextOffset += entry.size + ROW_SEPARATOR.length;
	}
	return Number.isSafeInteger(nextOffset);
}

function validHits(value: LogHits | undefined, expected: number): value is LogHits {
	if (!value || !Array.isArray(value.runs) || value.runs.length % 2 !== 0) return false;
	let count = 0;
	let previous = 0;
	for (let i = 0; i < value.runs.length; i += 2) {
		const first = value.runs[i];
		const last = value.runs[i + 1];
		if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first <= previous || last < first) return false;
		count += last - first + 1;
		previous = last;
	}
	return count === expected && value.count === expected;
}

async function indexCache(file: Blob): Promise<CacheIndex> {
	const decoder = new TextDecoder();
	let header = "";
	for (let start = 0; start < file.size; start += HEADER_CHUNK_BYTES) {
		const bytes = new Uint8Array(await file.slice(start, start + HEADER_CHUNK_BYTES).arrayBuffer());
		const newline = bytes.indexOf(10);
		if (newline < 0) {
			header += decoder.decode(bytes, {stream: true});
			if (!header.startsWith('{"version":1,"index":[')) break;
			continue;
		}
		header += decoder.decode(bytes.subarray(0, newline));
		if (!header.endsWith(INDEX_END)) break;
		const data: unknown = JSON.parse(header.slice(0, -INDEX_END.length) + "}");
		if (!validIndex(data)) break;
		const payloadStart = start + newline + 1;
		const last = data.index.at(-1);
		const payloadEnd = payloadStart + (last ? last.offset + last.size : 0);
		if (payloadEnd + CACHE_END.length !== file.size || await file.slice(payloadEnd).text() !== CACHE_END) break;
		return {entries: data.index, payload: file.slice(payloadStart, payloadEnd)};
	}
	throw new SyntaxError("日志搜索缓存索引无效");
}

async function readHits(payload: Blob, entry: CacheIndexEntry): Promise<LogHits> {
	try {
		const data: {query?: LogQuery; hits?: LogHits} | null = JSON.parse(
			await payload.slice(entry.offset, entry.offset + entry.size).text(),
		);
		if (data?.query && sameQuery(data.query, entry.query) && validHits(data.hits, entry.count)) return data.hits;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	throw new Error("日志搜索缓存内容无效");
}

function cacheLock(digest: string) {
	return "super-toolbox:log-search:" + digest;
}

function isMissingEntry(error: unknown) {
	return error instanceof DOMException && error.name === "NotFoundError";
}

async function withCacheAccess<T>(mode: LockMode, operation: () => T): Promise<Awaited<T>> {
	const locks = globalThis.navigator?.locks;
	return await (locks ? locks.request(CACHE_ACCESS_LOCK, {mode}, operation) : operation());
}

export class LogSearchCache {
	private readonly root: LogCacheDirectory;

	constructor(root: LogCacheDirectory) {
		this.root = root;
	}

	private async directory(create = false) {
		const hidden = await this.root.getDirectoryHandle(".cache", {create});
		return hidden.getDirectoryHandle("log-search-cache", {create});
	}

	private async read(digest: string): Promise<CacheIndex> {
		try {
			const directory = await this.directory();
			const file = await (await directory.getFileHandle(digest + ".json")).getFile();
			return await indexCache(file);
		} catch (error) {
			if (error instanceof SyntaxError || isMissingEntry(error)) {
				return {entries: [], payload: new Blob()};
			}
			throw error;
		}
	}

	async get(digest: string, query: LogQuery): Promise<LogHits | undefined> {
		const lookup = async () => {
			const {entries, payload} = await this.read(digest);
			const entry = entries.find(item => sameQuery(item.query, query));
			return entry && readHits(payload, entry);
		};
		const locks = globalThis.navigator?.locks;
		return withCacheAccess("shared", () => locks ? locks.request(cacheLock(digest), {mode: "shared"}, lookup) : lookup());
	}

	async remember(digest: string, query: LogQuery, find: () => Promise<LogHits>) {
		const update = async () => {
			const {entries, payload} = await this.read(digest);
			const previous = entries.find(item => sameQuery(item.query, query));
			if (previous) return {count: previous.count, cached: true};
			const hits = await find();
			const row = new Blob([JSON.stringify({query, hits})]);
			const separator = entries.length ? ROW_SEPARATOR : "";
			const offset = payload.size + separator.length;
			entries.push({query, count: hits.count, offset, size: row.size});

			// Offsets are byte counts relative to the searches array after the header newline.
			const header = JSON.stringify({version: 1, index: entries}).slice(0, -1) + INDEX_END + "\n";
			const document = new Blob([header, payload, separator, row, CACHE_END]);
			const directory = await this.directory(true);
			const file = await directory.getFileHandle(digest + ".json", {create: true});
			const stream = await file.createWritable();
			try {
				await stream.write(document);
				await stream.close();
			} catch (error) {
				await stream.abort().catch(() => {});
				throw error;
			}
			return {count: hits.count, cached: false};
		};
		const locks = globalThis.navigator?.locks;
		return withCacheAccess("shared", () => locks ? locks.request(cacheLock(digest), update) : update());
	}

	async clear(): Promise<number> {
		return withCacheAccess("exclusive", async () => {
			let directory: LogCacheDirectory;
			try {
				directory = await this.directory();
			} catch (error) {
				if (isMissingEntry(error)) return 0;
				throw error;
			}
			const names: string[] = [];
			for await (const entry of directory.values()) {
				if (entry.kind === "file" && CACHE_JSON_NAME.test(entry.name)) names.push(entry.name);
			}
			let removed = 0;
			for (const name of names) {
				try {
					await directory.removeEntry(name);
					removed++;
				} catch (error) {
					if (!isMissingEntry(error)) throw error;
				}
			}
			return removed;
		});
	}
}

export function createLogSearchCache(root: LogCacheDirectory) {
	return new LogSearchCache(root);
}
