import {Decimal, parseExact, stringifyExact} from "../../../../shared/precision.js";
import type {LoopResult, LoopResultSummary, LoopRunSnapshot} from "../../../../shared/httpClientLoop.js";
import {vaultDecrypt, vaultEncrypt, persistLoop, supportsLoopWrite} from "../../storage/native.js";
import {getVaultDb} from "./vaultDb.js";
import {resolveActiveKeyMaterial} from "./vaultService.js";

const FINISHED_RUN_CAP = 5;
const TEXT_CAP = 256 * 1024;

export function boundedResult(row: LoopResult): void {
	let remaining = TEXT_CAP;
	const limit = (value: string, bodyOwner?: {truncated?: boolean}): string => {
		const size = Buffer.byteLength(value, "utf8");
		if (size <= remaining) { remaining -= size; return value; }
		const result = Buffer.from(value, "utf8").subarray(0, remaining).toString("utf8");
		remaining = 0;
		row.truncated = true;
		if (bodyOwner) bodyOwner.truncated = true;
		return result + "\n[循环结果已截断]";
	};
	const response = row.response ?? row.partialResponse;
	if (response) {
		// The body has first priority. Later request/log truncation affects only the row flag.
		if (response.body != null) {
			const clipped = response as {bodyClipped?:boolean};
			if (clipped.bodyClipped) {
				delete clipped.bodyClipped;
				remaining = 0;
				response.truncated = true;
				response.body += "\n[循环结果已截断]";
			} else response.body = limit(response.body, response);
			response.truncated ??= false;
		}
		if (response.truncated) row.truncated = true;
		if (response.actualRequest) response.actualRequest.body = limit(response.actualRequest.body);
		if (response.logs) {
			if (response.logs.length > 1000) row.truncated = true;
			response.logs = response.logs.slice(0, 1000).map(log => limit(log));
		}
		for (const nested of [...(response.preRequests ?? []), ...(response.postRequests ?? [])]) {
			if (nested.truncated) row.truncated = true;
			nested.body = limit(nested.body, nested);
			nested.actualRequest.body = limit(nested.actualRequest.body);
		}
	}
}

function pack(value: unknown, key: string): string {
	return vaultEncrypt(stringifyExact(value)!, key);
}

function unpack<T>(value: string, key: string): T {
	// SQLite holds numeric JSON tokens. The Rust and browser JSON transports use
	// finite machine numbers, so expose exceptional snapshot values as exact text.
	return parseExact(vaultDecrypt(value, key), (_key, item) =>
		typeof item === "bigint" || item instanceof Decimal ? stringifyExact(item) : item
	) as T;
}

// Large source arrays belong in the detail, not in every row of a page.
function summary({response: _response, postVariables: _post, partialResponse: _partial, variables, ...row}: LoopResult, shared: LoopResult["variables"]): LoopResultSummary {
	const preview: LoopResult["variables"] = Object.create(null);
	for (const [name, value] of Object.entries(variables)) {
		preview[name] = shared[name] !== value && stringifyExact(value)!.length <= 1024 ? value :
			Array.isArray(value) ? `[数组 · ${value.length} 项，详见详情]` : "[长变量，详见详情]";
	}
	return {...row, variables: preview};
}

function prune() {
	getVaultDb().prepare(`DELETE FROM loop_data.loop_run WHERE id IN (
		SELECT id FROM loop_data.loop_run WHERE finished_order IS NOT NULL
		ORDER BY finished_order DESC, rowid DESC LIMIT -1 OFFSET ?
	)`).run(FINISHED_RUN_CAP);
}

type Variables = LoopResult["variables"];
type StoredDetail = LoopResult & {beforeRefs?: string[]; afterRefs?: string[]};

export function createRun(snapshot: LoopRunSnapshot, shared: Variables = {}) {
	const db = getVaultDb();
	const key = resolveActiveKeyMaterial();
	db.transaction(() => {
		db.prepare(`INSERT INTO loop_data.loop_run(id,request_id,case_id,snapshot_enc)
			VALUES(?,?,?,?)`).run(snapshot.id, snapshot.requestId, snapshot.caseId, pack(snapshot, key));
		if (Object.keys(shared).length) db.prepare("INSERT INTO loop_data.loop_input(run_id,variables_enc) VALUES(?,?)")
			.run(snapshot.id, pack(shared, key));
	})();
}

function compact(row: LoopResult, shared: Variables): StoredDetail {
	const beforeRefs: string[] = [], afterRefs: string[] = [];
	const omitShared = (values: Variables, refs: string[]) => Object.fromEntries(
		Object.entries(values).filter(([name, value]) => {
			if (!Object.hasOwn(shared, name) || shared[name] !== value) return true;
			refs.push(name);
			return false;
		})
	);
	return {...row, variables: omitShared(row.variables, beforeRefs),
		postVariables: omitShared(row.postVariables, afterRefs), beforeRefs, afterRefs};
}

export function persistRun(snapshot: LoopRunSnapshot, row?: LoopResult, shared: Variables = {}) {
	const db = getVaultDb();
	const key = resolveActiveKeyMaterial();
	if (row && (snapshot.state === "running" || snapshot.state === "stopping") && supportsLoopWrite()) {
		persistLoop(snapshot.id, row.iteration, stringifyExact(summary(row, shared))!,
			stringifyExact(compact(row, shared))!, stringifyExact(snapshot)!, key);
		return;
	}
	db.transaction(() => {
		if (row) {
			db.prepare(`INSERT INTO loop_data.loop_result(run_id,iteration,summary_enc,detail_enc)
				VALUES(?,?,?,?)`).run(snapshot.id, row.iteration, pack(summary(row, shared), key), pack(compact(row, shared), key));
		}
		const active = snapshot.state === "running" || snapshot.state === "stopping";
		db.prepare(`UPDATE loop_data.loop_run SET snapshot_enc=?,
			finished_order=CASE WHEN ? THEN NULL ELSE (SELECT coalesce(max(finished_order),0)+1 FROM loop_data.loop_run) END
			WHERE id=?`).run(pack(snapshot, key), Number(active), snapshot.id);
		if (!active) prune();
	})();
}

export function readRun(id?: string, requestId?: string, caseId?: string | null): LoopRunSnapshot | null {
	const db = getVaultDb();
	const record = (id !== undefined
		? db.prepare("SELECT snapshot_enc FROM loop_data.loop_run WHERE id=?").get(id)
		: db.prepare(`SELECT snapshot_enc FROM loop_data.loop_run
			WHERE (? IS NULL OR request_id=?) AND (? OR case_id IS ?) ORDER BY rowid DESC LIMIT 1`)
			.get(requestId || null, requestId || null, Number(caseId === undefined), caseId || null)
	) as {snapshot_enc: string} | undefined;
	if (!record) return null;
	const snapshot = unpack<LoopRunSnapshot>(record.snapshot_enc, resolveActiveKeyMaterial());
	// Callers check the live scheduler first. A persisted active state has no worker after restart.
	if (snapshot.state === "running" || snapshot.state === "stopping") {
		snapshot.state = "error";
		snapshot.stopReason = "error";
		snapshot.error = "执行已中断，仅保留已保存的轮次";
	}
	return snapshot;
}

export function readPage(id: string, offset: number, limit: number, total?: number): LoopResultSummary[] {
	const key = resolveActiveKeyMaterial();
	const db = getVaultDb();
	// Iterations are distinct positive integers. The snapshot count advances in the
	// same transaction as each insert, so max == count proves there are no gaps.
	// Avoid an extra lookup on shallow pages or when the caller has no snapshot.
	const dense = offset >= 256 && total !== undefined &&
		(db.prepare("SELECT iteration FROM loop_data.loop_result WHERE run_id=? ORDER BY iteration DESC LIMIT 1")
			.get(id) as {iteration:number} | undefined)?.iteration === total;
	const records = (dense
		? db.prepare("SELECT summary_enc FROM loop_data.loop_result WHERE run_id=? AND iteration>? ORDER BY iteration LIMIT ?")
			.all(id, offset, limit)
		: db.prepare("SELECT summary_enc FROM loop_data.loop_result WHERE run_id=? ORDER BY iteration LIMIT ? OFFSET ?")
			.all(id, limit, offset)) as {summary_enc:string}[];
	return records.map(row => unpack<LoopResultSummary>(row.summary_enc, key));
}

// Export one consistent set of completed iteration numbers even if concurrent workers
// finish out of order. The usual dense case only needs the last composite index key.
export function readIterationGaps(id: string, total: number) {
	const db = getVaultDb();
	const last = db.prepare("SELECT iteration FROM loop_data.loop_result WHERE run_id=? ORDER BY iteration DESC LIMIT 1")
		.get(id) as {iteration:number} | undefined;
	if (!last || last.iteration === total) return [];
	return db.prepare(`SELECT prev+1 AS first, iteration-1 AS last FROM (
		SELECT iteration,lag(iteration,1,0) OVER (ORDER BY iteration) AS prev
		FROM loop_data.loop_result WHERE run_id=?
	) WHERE iteration>prev+1 ORDER BY iteration`).all(id) as {first:number;last:number}[];
}

export function readDetail(id: string, iteration: number): LoopResult | null;
export function readDetail(id: string, iteration: number, bodyOnly: boolean): LoopResult | Pick<LoopResult,"iteration"|"state"|"truncated"|"partialResponse"> | null;
export function readDetail(id: string, iteration: number, bodyOnly = false) {
	const record = getVaultDb().prepare("SELECT detail_enc FROM loop_data.loop_result WHERE run_id=? AND iteration=?")
		.get(id, iteration) as {detail_enc:string} | undefined;
	if (!record) return null;
	const key = resolveActiveKeyMaterial();
	const {beforeRefs = [], afterRefs = [], ...row} = unpack<StoredDetail>(record.detail_enc, key);
	if (bodyOnly) {
		const response = row.response ?? row.partialResponse;
		return {iteration:row.iteration, state:row.state, truncated:row.truncated,
			partialResponse: response && {body:response.body, truncated:response.truncated}};
	}
	if (beforeRefs.length || afterRefs.length) {
		const input = getVaultDb().prepare("SELECT variables_enc FROM loop_data.loop_input WHERE run_id=?").get(id) as {variables_enc:string};
		const shared = unpack<Variables>(input.variables_enc, key);
		const restore = (names: string[], values: Variables) =>
			({...Object.fromEntries(names.map(name => [name, shared[name]])), ...values});
		row.variables = restore(beforeRefs, row.variables);
		row.postVariables = restore(afterRefs, row.postVariables);
	}
	return row;
}

// Key changes run inside the vault transaction. Process only one detail at a time.
export function reencryptLoopResults(from: string, to: string) {
	const db = getVaultDb();
	const rotate = (text: string) => vaultEncrypt(vaultDecrypt(text, from), to);
	const runs = db.prepare("SELECT id,snapshot_enc FROM loop_data.loop_run").all() as {id:string; snapshot_enc:string}[];
	const next = db.prepare(`SELECT iteration,summary_enc,detail_enc FROM loop_data.loop_result
		WHERE run_id=? AND iteration>? ORDER BY iteration LIMIT 1`);
	const update = db.prepare("UPDATE loop_data.loop_result SET summary_enc=?,detail_enc=? WHERE run_id=? AND iteration=?");
	for (const run of runs) {
		db.prepare("UPDATE loop_data.loop_run SET snapshot_enc=? WHERE id=?").run(rotate(run.snapshot_enc), run.id);
		const input = db.prepare("SELECT variables_enc FROM loop_data.loop_input WHERE run_id=?").get(run.id) as {variables_enc:string} | undefined;
		if (input) db.prepare("UPDATE loop_data.loop_input SET variables_enc=? WHERE run_id=?").run(rotate(input.variables_enc), run.id);
		let cursor = 0;
		for (;;) {
			const row = next.get(run.id, cursor) as {iteration:number; summary_enc:string; detail_enc:string} | undefined;
			if (!row) break;
			update.run(rotate(row.summary_enc), rotate(row.detail_enc), run.id, row.iteration);
			cursor = row.iteration;
		}
	}
}

export function clearLoopResults() {
	getVaultDb().prepare("DELETE FROM loop_data.loop_run").run();
}
