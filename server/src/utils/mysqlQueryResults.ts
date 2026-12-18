import {createHash, randomBytes} from "node:crypto";
import {
	databaseQueryPageSize, type DatabaseAutomaticQueryPage, type DatabaseCell, type DatabaseQueryPage, type DatabaseQueryReplay, type DatabaseResultSet
} from "../../../shared/databaseManager.js";
import {MysqlQueryBatch} from "./mysqlQueryBatch.js";

const expiryMs = 300_000;
const cacheBudget = 96 * 1024 * 1024;
const batchBudget = 32 * 1024 * 1024;
const resultBudget = 16 * 1024 * 1024;

export type MysqlResultQueryContext = {session: symbol; fingerprint: string; database?: string; sqlMode: string; canReconnect: boolean};
export type ResultReplay = Pick<DatabaseQueryReplay, "sql" | "replayToken">;
type StoredQuery = {digest: string; token: string; automatic: boolean; context: MysqlResultQueryContext};
const digest = (sql: string) => createHash("sha256").update(sql, "utf16le").digest("hex");
type StoredResult = {info: DatabaseResultSet; rows: Buffer[]; editIds: (string | null)[]; bytes: number; full: boolean; query?: StoredQuery};
type Batch = {
	id: string; connectionId: string; sessionId: string; results: StoredResult[]; bytes: number; running: boolean; accessed: number; rowsExpired?: boolean;
};

export class MysqlQueryResults {
	private batches = new Map<string, Batch>();
	private bytes = 0;

	get hasBatches() {
		return this.batches.size > 0;
	}

	start(connectionId: string, sessionId: string) {
		this.release(connectionId, sessionId);
		// Bound abandoned consoles independently of the five-minute row budget.
		if (this.batches.size >= 128) {
			const oldest = [...this.batches.values()].filter(b => !b.running).sort((a, b) => a.accessed - b.accessed)[0];
			if (oldest) this.remove(oldest);
		}
		const batch: Batch = {id: randomBytes(16).toString("hex"), connectionId, sessionId,
			results: [], bytes: 0, running: true, accessed: Date.now()};
		this.batches.set(sessionId, batch);
		return batch;
	}

	addResult(batch: Batch, info: DatabaseResultSet): StoredResult {
		const result = {info, rows: [], editIds: [], bytes: 0, full: false};
		batch.results.push(result);
		return result;
	}

	addRow(batch: Batch, result: StoredResult, row: DatabaseCell[], editId?: string): void {
		if (result.full) return;
		const encoded = Buffer.from(JSON.stringify(row));
		const bytes = encoded.length + 64;
		if (result.bytes + bytes > resultBudget || batch.bytes + bytes > batchBudget ||
			this.batches.get(batch.sessionId) !== batch || !this.reserve(bytes)) {
			result.full = true;
			result.info.truncated = true;
			return;
		}
		result.rows.push(encoded);
		if (result.info.editableColumns || result.info.rowSource && !result.info.readOnly) result.editIds.push(editId ?? null);
		result.bytes += bytes;
		batch.bytes += bytes;
		this.bytes += bytes;
	}

	discardLast(batch: Batch, result: StoredResult | undefined): void {
		if (!result || batch.results.at(-1) !== result) return;
		batch.results.pop();
		batch.bytes -= result.bytes;
		if (this.batches.get(batch.sessionId) === batch) this.bytes -= result.bytes;
		result.rows.length = 0;
		result.editIds.length = 0;
		result.full = true;
	}

	setResultQuery(batch: Batch, index: number, sql: string, automatic: boolean, context: MysqlResultQueryContext): void {
		const result = batch.results[index];
		if (!result?.info.columns || batch.results.length !== index + 1) return;
		result.query = {digest: digest(sql), token: randomBytes(24).toString("hex"), automatic, context};
	}

	clearResultQueries(batch: Batch): void {
		for (const result of batch.results) result.query = undefined;
	}

	clearEdits(batch: Batch): void {
		for (const result of batch.results) {
			delete result.info.editableColumns;
			delete result.info.editColumnTypes;
			result.editIds.length = 0;
		}
	}

	complete(batch: Batch, size = databaseQueryPageSize): DatabaseResultSet[] {
		batch.running = false;
		batch.accessed = Date.now();
		return batch.results.map((result) => {
			const response = this.describe(result, size);
			// SQL and its display prefix belong only to the response.
			result.info = {...result.info, summary: ""};
			delete result.info.sql;
			return response;
		});
	}

	private describe({info, rows, editIds, full, query}: StoredResult, size: number, start = 0): DatabaseResultSet {
		return info.columns ? {...info, rows: readRows(rows, start, size), rowCount: rows.length,
			...(editIds.length ? {editIds: editIds.slice(start, start + size)} : {}),
			...(query ? {refreshable: true, replayToken: query.token} : {}),
			...(query?.automatic ? {hasNext: !full && rows.length >= databaseQueryPageSize} : {})} : info;
	}

	queryContext(connectionId: string, sessionId: string, batchId: string, index: number, replay: ResultReplay) {
		const stored = this.findBatch(connectionId, sessionId, batchId)?.results[index]?.query;
		if (!stored || stored.token !== replay.replayToken || stored.digest !== digest(replay.sql)) return;
		return stored.context;
	}

	async refresh(connectionId: string, sessionId: string, batchId: string, index: number, page: number, replay: ResultReplay,
		read: (batch: Batch, sql: string, info: DatabaseResultSet) => Promise<void>): Promise<{result: DatabaseResultSet; page: number} | undefined> {
		const batch = this.findBatch(connectionId, sessionId, batchId);
		const original = batch?.results[index];
		if (!batch || !original || !this.queryContext(connectionId, sessionId, batchId, index, replay)) return undefined;
		const query = new MysqlQueryBatch(replay.sql).next();
		if (!query || query.originalSql !== replay.sql) return undefined;
		const savedResults = batch.results.length;
		const readPage = async (page: number) => {
			const sql = page === 1 ? query.sql : query.sqlAtOffset?.((page - 1) * databaseQueryPageSize) ?? query.sql;
			await read(batch, sql, original.info);
			const result = batch.results[savedResults];
			if (this.batches.get(sessionId) !== batch || !result?.info.columns || batch.results.length !== savedResults + 1 ||
				(result.full && !result.rows.length)) return undefined;
			return result;
		};
		batch.running = true;
		try {
			let refreshed = await readPage(page);
			if (!refreshed) return undefined;
			if (query.sqlAtOffset && page > 1 && !refreshed.rows.length) {
				this.discardLast(batch, refreshed);
				// Find the last remaining page without walking every offset after a large deletion.
				let first = 1;
				let last = page - 1;
				while (first < last) {
					const candidate = Math.ceil((first + last) / 2);
					const probe = await readPage(candidate);
					if (!probe) return undefined;
					if (probe.rows.length) first = candidate;
					else last = candidate - 1;
					this.discardLast(batch, probe);
				}
				page = first;
				refreshed = await readPage(page);
				if (!refreshed) return undefined;
			}
			if (!query.sqlAtOffset) page = Math.min(page, Math.max(1, Math.ceil(refreshed.rows.length / databaseQueryPageSize)));
			refreshed.query = original.query;
			refreshed.info = {...refreshed.info, summary: ""};
			delete refreshed.info.sql;
			const result = this.describe(refreshed, databaseQueryPageSize, query.sqlAtOffset ? 0 : (page - 1) * databaseQueryPageSize);
			// An offset page is returned to the caller, while the first-page cache stays at offset zero.
			if (page === 1 || !query.sqlAtOffset) {
				batch.rowsExpired = false;
				batch.results[index] = refreshed;
				batch.results[savedResults] = original;
			}
			return {result: {...result, sql: replay.sql, summary: query.summary}, page};
		} finally {
			while (batch.results.length > savedResults) this.discardLast(batch, batch.results.at(-1));
			batch.running = false;
			batch.accessed = Date.now();
		}
	}

	page(connectionId: string, sessionId: string, batchId: string, index: number, page: number, size: number, includeColumns = false):
		(DatabaseQueryPage & {columns?: string[]}) | undefined {
		const batch = this.findBatch(connectionId, sessionId, batchId);
		if (!batch) return undefined;
		const result = batch.results[index];
		if (!result?.info.columns) return undefined;
		batch.accessed = Date.now();
		const start = (page - 1) * size;
		return {rows: readRows(result.rows, start, size), total: result.rows.length,
			...(result.info.readOnly !== undefined ? {readOnly: result.info.readOnly} : {}),
			...(result.info.updateDeniedColumns ? {updateDeniedColumns: result.info.updateDeniedColumns} : {}),
			...(result.editIds.length ? {editIds: result.editIds.slice(start, start + size)} : {}),
			...(includeColumns ? {columns: result.info.columns} : {})};
	}

	async automaticPage(connectionId: string, sessionId: string, batchId: string, index: number, page: number, replay: ResultReplay,
		read: (batch: Batch, sql: string, info: DatabaseResultSet) => Promise<void>): Promise<Omit<DatabaseAutomaticQueryPage, "pendingTransaction"> | undefined> {
		const batch = this.findBatch(connectionId, sessionId, batchId);
		const original = batch?.results[index];
		if (!batch || !original?.query?.automatic || !this.queryContext(connectionId, sessionId, batchId, index, replay)) return undefined;
		const query = new MysqlQueryBatch(replay.sql).next();
		if (!query?.sqlAtOffset || query.originalSql !== replay.sql) return undefined;
		const savedResults = batch.results.length;
		batch.running = true;
		try {
			// Stream the requested page under the existing budgets without replacing any original result.
			await read(batch, page === 1 ? query.sql : query.sqlAtOffset((page - 1) * databaseQueryPageSize), original.info);
			const result = batch.results[savedResults];
			if (this.batches.get(sessionId) !== batch || !result?.info.columns || batch.results.length !== savedResults + 1) return undefined;
			return {columns: result.info.columns, rows: readRows(result.rows, 0, databaseQueryPageSize), truncated: Boolean(result.info.truncated),
				...(result.info.readOnly !== undefined ? {readOnly: result.info.readOnly} : {}),
				...(result.info.updateDeniedColumns ? {updateDeniedColumns: result.info.updateDeniedColumns} : {}),
				rowSource: result.info.rowSource, editColumnTypes: result.info.editColumnTypes,
				...(result.editIds.length ? {editIds: result.editIds.slice(0, databaseQueryPageSize)} : {}),
				hasNext: !result.full && result.rows.length >= databaseQueryPageSize};
		} finally {
			while (batch.results.length > savedResults) this.discardLast(batch, batch.results.at(-1));
			batch.running = false;
			batch.accessed = Date.now();
		}
	}

	release(connectionId: string, sessionId: string): void {
		const batch = this.batches.get(sessionId);
		if (batch?.connectionId === connectionId) this.remove(batch);
	}

	forget(connectionId: string): void {
		for (const batch of this.batches.values()) if (batch.connectionId === connectionId) this.remove(batch);
	}

	sweep(locked: boolean): void {
		const now = Date.now();
		for (const batch of this.batches.values()) {
			if (locked) this.remove(batch);
			else if (!batch.running && now - batch.accessed > expiryMs) this.expireRows(batch);
		}
	}

	clear(): void {
		for (const batch of this.batches.values()) this.remove(batch);
	}

	private findBatch(connectionId: string, sessionId: string, batchId: string): Batch | undefined {
		const batch = this.batches.get(sessionId);
		if (!batch || batch.id !== batchId || batch.connectionId !== connectionId || batch.running) return undefined;
		if (Date.now() - batch.accessed > expiryMs) this.expireRows(batch);
		if (this.batches.get(sessionId) === batch) return batch;
	}

	// Keep only the per-result verification context until a new run, close or vault lock.
	private expireRows(batch: Batch): void {
		if (batch.rowsExpired) return;
		if (!batch.results.some(result => result.query)) return this.remove(batch);
		batch.rowsExpired = true;
		this.bytes -= batch.bytes;
		batch.bytes = 0;
		for (const result of batch.results) {
			const {statement, part, autoLimit, readOnly} = result.info;
			result.info = {statement, part, autoLimit, readOnly, summary: ""};
			result.bytes = 0;
			result.rows = [];
			result.editIds = [];
		}
	}

	private reserve(bytes: number): boolean {
		if (this.bytes + bytes <= cacheBudget) return true;
		const candidates = [...this.batches.values()].filter((batch) => !batch.running && batch.bytes).sort((a, b) => a.accessed - b.accessed);
		for (const batch of candidates) {
			this.expireRows(batch);
			if (this.bytes + bytes <= cacheBudget) return true;
		}
		return false;
	}

	private remove(batch: Batch): void {
		if (this.batches.get(batch.sessionId) !== batch) return;
		this.batches.delete(batch.sessionId);
		this.bytes -= batch.bytes;
		// Release the row buffers even if an interrupted command still holds this batch.
		for (const result of batch.results) result.rows.length = 0;
	}
}

function readRows(rows: Buffer[], start: number, size: number): DatabaseCell[][] {
	return rows.slice(start, start + size).map((row) => JSON.parse(row.toString("utf8")) as DatabaseCell[]);
}
