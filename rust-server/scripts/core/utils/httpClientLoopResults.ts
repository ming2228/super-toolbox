import type {LoopResult, LoopResultSummary, LoopRunSnapshot} from "../../../../shared/httpClientLoop.js";
import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {getVaultDb} from "./vaultDb.js";
import {resolveActiveKeyMaterial} from "./vaultService.js";

const FINISHED_RUN_CAP = 5;

function pack(value: unknown, key: string): string {
	return vaultEncrypt(JSON.stringify(value), key);
}

function unpack<T>(value: string, key: string): T {
	return JSON.parse(vaultDecrypt(value, key));
}

// Large source arrays belong in the detail, not in every row of a page.
function summary({response: _response, postVariables: _post, partialResponse: _partial, variables, ...row}: LoopResult): LoopResultSummary {
	const preview: LoopResult["variables"] = Object.create(null);
	for (const [name, value] of Object.entries(variables)) {
		preview[name] = JSON.stringify(value).length <= 1024 ? value :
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

export function createRun(snapshot: LoopRunSnapshot) {
	getVaultDb().prepare(`INSERT INTO loop_data.loop_run(id,request_id,case_id,snapshot_enc)
		VALUES(?,?,?,?)`).run(snapshot.id, snapshot.requestId, snapshot.caseId, pack(snapshot, resolveActiveKeyMaterial()));
}

export function persistRun(snapshot: LoopRunSnapshot, row?: LoopResult) {
	const db = getVaultDb();
	const key = resolveActiveKeyMaterial();
	db.transaction(() => {
		if (row) {
			db.prepare(`INSERT INTO loop_data.loop_result(run_id,iteration,summary_enc,detail_enc)
				VALUES(?,?,?,?)`).run(snapshot.id, row.iteration, pack(summary(row), key), pack(row, key));
		}
		const active = snapshot.state === "running" || snapshot.state === "stopping";
		db.prepare(`UPDATE loop_data.loop_run SET snapshot_enc=?,
			finished_order=CASE WHEN ? THEN NULL ELSE (SELECT coalesce(max(finished_order),0)+1 FROM loop_data.loop_run) END
			WHERE id=?`).run(pack(snapshot, key), active, snapshot.id);
		if (!active) prune();
	})();
}

export function readRun(id?: string, requestId?: string, caseId?: string | null): LoopRunSnapshot | null {
	const db = getVaultDb();
	const record = (id !== undefined
		? db.prepare("SELECT snapshot_enc FROM loop_data.loop_run WHERE id=?").get(id)
		: db.prepare(`SELECT snapshot_enc FROM loop_data.loop_run
			WHERE (? IS NULL OR request_id=?) AND (? OR case_id IS ?) ORDER BY rowid DESC LIMIT 1`)
			.get(requestId || null, requestId || null, caseId === undefined, caseId || null)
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

export function readPage(id: string, offset: number, limit: number): LoopResultSummary[] {
	const key = resolveActiveKeyMaterial();
	const records = getVaultDb().prepare(`SELECT summary_enc FROM loop_data.loop_result
		WHERE run_id=? AND iteration>? ORDER BY iteration LIMIT ?`).all(id, offset, limit) as {summary_enc:string}[];
	return records.map(row => unpack<LoopResultSummary>(row.summary_enc, key));
}

export function readDetail(id: string, iteration: number): LoopResult | null {
	const record = getVaultDb().prepare("SELECT detail_enc FROM loop_data.loop_result WHERE run_id=? AND iteration=?")
		.get(id, iteration) as {detail_enc:string} | undefined;
	return record ? unpack<LoopResult>(record.detail_enc, resolveActiveKeyMaterial()) : null;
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
