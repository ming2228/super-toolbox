import Database from "better-sqlite3";
import path from "node:path";
import {ensureSqliteDir} from "./sqlitePath.js";

const sweepIntervalMs = 60_000;
const defaultMemoryBudget = 8 * 1024 * 1024;
const defaultMemoryEntries = 512;

type CacheType = "boolean" | "string" | "json" | "number" | "BigInt" | "Date" | "binary" | "blob";
type EncodedValue = {type: CacheType; value: string};
type CacheEntry = EncodedValue & {id: string; end_time: number};

function plainJson(value: unknown): value is object {
	return Array.isArray(value) || (value !== null && typeof value === "object" &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null));
}

function encode(value: unknown): EncodedValue | Promise<EncodedValue> {
	switch (typeof value) {
		case "boolean": return {type: "boolean", value: value ? "1" : "0"};
		case "string": return {type: "string", value};
		case "number":
			if (Number.isFinite(value)) return {type: "number", value: Object.is(value, -0) ? "-0" : String(value)};
			break;
		case "bigint": return {type: "BigInt", value: value.toString()};
		case "object":
			if (value instanceof Date) return {type: "Date", value: value.toISOString()};
			if (value instanceof Uint8Array) return {type: "binary", value: Buffer.from(value).toString("base64")};
			if (value instanceof Blob) return value.arrayBuffer().then((buffer) => ({
				type: "blob", value: JSON.stringify({mime: value.type, data: Buffer.from(buffer).toString("base64")})
			}));
			if (plainJson(value)) return {type: "json", value: JSON.stringify(value)};
	}
	throw new TypeError("不支持的缓存值类型");
}

function binaryFromBase64(value: string): Buffer | null {
	const buffer = Buffer.from(value, "base64");
	return buffer.toString("base64") === value ? buffer : null;
}

function decode({type, value}: EncodedValue): unknown {
	switch (type) {
		case "boolean": return value === "1" ? true : value === "0" ? false : null;
		case "string": return value;
		case "json": {
			const data: unknown = JSON.parse(value);
			return plainJson(data) ? data : null;
		}
		case "number": {
			const number = Number(value);
			return Number.isFinite(number) && (String(number) === value || value === "-0") ? number : null;
		}
		case "BigInt": return /^-?\d+$/.test(value) ? BigInt(value) : null;
		case "Date": {
			const date = new Date(value);
			return Number.isFinite(date.getTime()) && date.toISOString() === value ? date : null;
		}
		case "binary": return binaryFromBase64(value);
		case "blob": {
			const blob = JSON.parse(value) as {data?: unknown; mime?: unknown} | null;
			if (typeof blob?.data !== "string" || typeof blob.mime !== "string") return null;
			const bytes = binaryFromBase64(blob.data);
			return bytes ? new Blob([Uint8Array.from(bytes)], {type: blob.mime}) : null;
		}
		default: return null;
	}
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const entryBytes = ({id, value}: CacheEntry) => Buffer.byteLength(id) + Buffer.byteLength(value) + 64;

export class ServerCache {
	private database?: Database.Database;
	private readonly timer: ReturnType<typeof setInterval>;
	private closed = false;
	private memory = new Map<string, CacheEntry>();
	private memoryBytes = 0;

	constructor(private readonly options: {file?: string; memoryBudget?: number; memoryEntries?: number} = {}) {
		this.timer = setInterval(() => {
			try {this.sweep();} catch { /* Retry at the next cleanup interval. */ }
		}, sweepIntervalMs).unref();
	}

	private db(): Database.Database {
		if (this.closed) throw new Error("缓存已关闭");
		if (this.database) return this.database;
		const database = new Database(this.options.file ?? path.join(ensureSqliteDir(), "cache.db"));
		try {
			database.pragma("journal_mode = WAL");
			database.exec(`CREATE TABLE IF NOT EXISTS cache_entry (
				id TEXT NOT NULL PRIMARY KEY,
				value TEXT NOT NULL,
				type TEXT NOT NULL,
				end_time INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS cache_entry_end_time_idx ON cache_entry(end_time);`);
		} catch (error) {
			database.close();
			throw error;
		}
		this.database = database;
		return database;
	}

	async set(id: string, value: unknown, ttlSeconds: number): Promise<void> {
		if (typeof id !== "string" || !id.length || !Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
			throw new RangeError("缓存需要非空 key 和正整数有效期");
		}
		const encodedValue = encode(value);
		const encoded = encodedValue instanceof Promise ? await encodedValue : encodedValue;
		const entry = {id, ...encoded, end_time: Math.ceil(Date.now() / 1000) + ttlSeconds};
		this.db().prepare(`INSERT INTO cache_entry (id, value, type, end_time) VALUES (@id, @value, @type, @end_time)
			ON CONFLICT(id) DO UPDATE SET value = excluded.value, type = excluded.type, end_time = excluded.end_time`).run(entry);
		this.remember(entry);
	}

	get(id: string): unknown {
		const inMemory = this.memory.get(id);
		const entry = inMemory ?? (this.db().prepare("SELECT id, value, type, end_time FROM cache_entry WHERE id = ?").get(id) as CacheEntry | undefined);
		if (!entry) return null;
		const now = nowSeconds();
		if (entry.end_time <= now) {
			this.evict(id);
			this.db().prepare("DELETE FROM cache_entry WHERE id = ? AND end_time <= ?").run(id, now);
			return null;
		}

		let value: unknown = null;
		try {value = decode(entry);} catch { /* Invalid records are removed below. */ }
		if (value === null) {
			this.evict(id);
			this.db().prepare("DELETE FROM cache_entry WHERE id = @id AND value = @value AND type = @type AND end_time = @end_time").run(entry);
			return null;
		}
		this.remember(entry);
		return value;
	}

	delete(id: string): void {
		this.evict(id);
		this.db().prepare("DELETE FROM cache_entry WHERE id = ?").run(id);
	}

	deletePrefix(prefix: string): void {
		for (const id of this.memory.keys()) if (id.startsWith(prefix)) this.evict(id);
		this.db().prepare("DELETE FROM cache_entry WHERE instr(id, ?) = 1").run(prefix);
	}

	sweep(): void {
		const now = nowSeconds();
		for (const [id, entry] of this.memory) if (entry.end_time <= now) this.evict(id);
		this.db().prepare("DELETE FROM cache_entry WHERE end_time <= ?").run(now);
	}

	close(): void {
		this.closed = true;
		clearInterval(this.timer);
		this.memory.clear();
		this.memoryBytes = 0;
		this.database?.close();
		this.database = undefined;
	}

	private remember(entry: CacheEntry): void {
		this.evict(entry.id);
		const bytes = entryBytes(entry);
		const budget = this.options.memoryBudget ?? defaultMemoryBudget;
		const maxEntries = this.options.memoryEntries ?? defaultMemoryEntries;
		if (bytes > budget || maxEntries < 1) return;
		for (const id of this.memory.keys()) {
			if (this.memory.size < maxEntries && this.memoryBytes + bytes <= budget) break;
			this.evict(id);
		}
		this.memory.set(entry.id, entry);
		this.memoryBytes += bytes;
	}

	private evict(id: string): void {
		const entry = this.memory.get(id);
		if (!entry) return;
		this.memory.delete(id);
		this.memoryBytes -= entryBytes(entry);
	}
}
