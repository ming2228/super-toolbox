import type {DatabaseExportSource, DatabaseRow} from "../../../shared/databaseManager.ts";
import type {LoadDatabaseCellText} from "../components/DatabaseCellPreview.tsx";
import type {Field, Rule} from "../components/databaseScripts.ts";
import {processExportBatch, type Batch} from "./databaseExportProcessing.ts";
import type {DatabaseQuery, DatabaseQueryReplay} from "../../../shared/databaseManager.ts";
import {apiUrl, isDesktopApp, serviceSocketUrl} from "./apiBase.ts";
import {isLocalRunnerService} from "./serviceContext.ts";
import type {DownloadRecord} from "./appDownloads.ts";
import request from "./defaultInstance.ts";
import raw from "./rawInstance.ts";

type ExportSource =
	| ({source: "query"; batchId: string} & Omit<DatabaseQueryReplay, "page">)
	| ({source: "table"; session: string; database: string; table: string} & Pick<DatabaseQuery, "filterColumn" | "filter" | "where">);

export type ExportColumn = {
	index:number; alias:string; selected:boolean; filter?:Rule; transform?:Rule;
};
export type ExportPlan = {
	source?: ExportSource["source"];
	fields:Field[]; columns:ExportColumn[]; discardFilterErrors:boolean; keepTransformErrors:boolean; limitBy:"filtered"|"query";
};
export type DatabaseExportTarget = {
	exportLayout?: DatabaseExportSource[] | null;
	connectionId: string;
	name: string;
	input: ExportSource;
	manualLimit?: boolean;
	grid?: {fields:Field[]; sourceColumns:string[]; columns:ExportColumn[]; rows:readonly DatabaseRow[]; page:number; loadCellText:LoadDatabaseCellText};
};
export type ExportOptions = {format: "xlsx" | "csv" | "json"; threads: number; limit?: number; plan?:ExportPlan};
export type ExportProgress = {
	ticket?: string;
	reconnect?: boolean;
	status: "running" | "done" | "failed" | "cancelled";
	rows: number;
	readRows?: number;
	filterErrors?: number;
	transformErrors?: number;
	filteredRows?: number;
	totalRows?: number | null;
	sql?: string;
	elapsedMs: number;
	message?: string;
	stopWarning?: string;
};

const headers = {"X-Super-Toolbox-Database": "1"};

export class ExportCancelError extends Error {
	readonly retry: () => Promise<void>;
	readonly exportFailure?: string;
	readonly expired: boolean;
	constructor(message: string, retry: () => Promise<void>, exportFailure?: string, expired = false) {
		super(exportFailure ? `${exportFailure}；${message}` : message);
		this.retry = retry;
		this.exportFailure = exportFailure;
		this.expired = expired;
	}
}

async function cancelExport(job: string, exportFailure?: string): Promise<void> {
	const retry = () => cancelExport(job, exportFailure);
	let response;
	try {
		response = await request.post<null>(`${job}/cancel`, {}, {headers, timeout: 12000});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new ExportCancelError(`无法确认导出已取消，${detail}`, retry, exportFailure);
	}
	if (!response.success) {
		const expired = response.code === 410;
		throw new ExportCancelError(expired ? response.message : `无法确认导出已取消，${response.message}`, retry, exportFailure, expired);
	}
}

async function download(url: string, signal: AbortSignal) {
	const response = await raw.post<Blob>(url, {}, {
		headers, signal, responseType: "blob", timeout: 0, validateStatus: () => true
	});
	const mime = String(response.headers["content-type"] || response.data.type).split(";")[0].trim().toLowerCase();
	// Every format, including a JSON export, is delivered as octet-stream.
	if (response.status === 200 && mime === "application/octet-stream") return response.data;
	if (mime === "application/json" && response.data.size <= 65536) {
		const error = JSON.parse(await response.data.text()) as {message?: string};
		throw new Error(error.message || "下载导出文件失败");
	}
	throw new Error(`下载导出文件失败（HTTP ${response.status}）`);
}

function waitForPoll(signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, 600);
		signal.addEventListener("abort", finish, {once: true});
	});
}

// The WebSocket is the liveness signal. Status polls and unused tickets
// must never extend the server's 30-second disconnect grace period.
class ExportWatch {
	private socket?: WebSocket;
	private retryAt = 0;
	get attach() { return !this.socket && Date.now() >= this.retryAt; }

	update({ticket,reconnect}:ExportProgress) {
		if (reconnect) this.close();
		if (!ticket || this.socket) return;
		try {
			const socket = new WebSocket(serviceSocketUrl("/databaseManager/query-watch"));
			this.socket = socket;
			const timer = setTimeout(() => socket.close(), 8000);
			socket.onopen = () => { if (socket === this.socket) socket.send(ticket); };
			socket.onmessage = event => { if (event.data === "ready") clearTimeout(timer); };
			socket.onclose = () => {
				clearTimeout(timer);
				if (this.socket === socket) {
					this.socket = undefined;
					this.retryAt = Date.now() + 500;
				}
			};
		} catch {
			this.retryAt = Date.now() + 1000;
		}
	}

	close() {
		this.socket?.close();
		this.socket = undefined;
	}
}

// Only replay idempotent operations, never re-create an export or resubmit SQL.
async function pollExport<T>(url:string, body:unknown, signal:AbortSignal) {
	const deadline = Date.now() + 30_000;
	for (;;) {
		signal.throwIfAborted();
		const reply = await request.post<T>(url,body,{headers,signal,timeout:8000});
		signal.throwIfAborted();
		if (reply.success || !(reply.code >= 500) || Date.now() >= deadline) return reply;
		await waitForPoll(signal);
	}
}

function processingFor(target:DatabaseExportTarget, plan:ExportPlan, limit?:number) {
	const selected = plan.columns.filter(c => c.selected);
	const columns = selected.map(c => c.alias.trim());
	if (!columns.length || columns.includes("") || new Set(columns).size !== columns.length)
		throw Error("请至少选择一列，导出字段名不能为空或重复");
	const local = plan.columns.some(c => c.filter || (c.selected && c.transform));
	return {columns, sourceColumns:target.grid?.sourceColumns ?? plan.fields.map(f => f.name),
		sourceTypes:plan.fields.map(f => f.type),
		limit, limitBy:plan.limitBy, ...(!local ? {projection:selected.map(c => c.index)} : {})};
}

// One ordered reader, bounded parallel evaluation and one ordered writer.
// Never wait for a full window before submitting the first completed batch.
export async function pumpBatches(job:string, plan:ExportPlan, threads:number, signal:AbortSignal, process = processExportBatch, submitNext = false) {
	const local = new AbortController();
	const stop = () => local.abort(signal.reason);
	signal.addEventListener("abort",stop,{once:true});
	let nextId = 0;
	let previousBatch: Awaited<ReturnType<typeof process>> | undefined;
	let done = false;
	const pending:Promise<void>[] = [];
	try {
		signal.throwIfAborted();
		while (!done) {
			if (pending.length >= threads) await pending.shift();
			if (done) break;
			local.signal.throwIfAborted();
			const body = previousBatch ? {id:nextId,submit:previousBatch} : {id:nextId};
			const response = await pollExport<Batch | {done:true} | {waiting:true}>(job + "/next", body, local.signal);
			previousBatch = undefined;
			if (done) break;
			if (!response.success || !response.result) throw Error(response.message || "读取导出批次失败");
			const batch = response.result;
			if ("done" in batch) break;
			if ("waiting" in batch) continue;
			if (batch.id !== nextId++) throw Error("导出批次顺序异常");
			if (submitNext && threads === 1) {
				// Keep parallel workers independent. A serial worker can submit the
				// finished batch and request its successor in one round trip.
				previousBatch = await process(batch,plan,local.signal);
				continue;
			}
			const previous = pending.at(-1);
			// A later batch may fail before the previous submit reaches the row limit.
			const submit = Promise.allSettled([process(batch,plan,local.signal), previous]).then(async ([result]) => {
				if (done) return;
				local.signal.throwIfAborted();
				if (result.status === "rejected") throw result.reason;
				const reply = await pollExport<{done:boolean}>(job + "/submit",result.value,local.signal);
				if (!reply.success || !reply.result) throw Error(reply.message || "写入导出批次失败");
				if (reply.result.done) {
					done = true;
					local.abort();
				}
			}).catch(error => local.abort(error));
			pending.push(submit);
		}
		await Promise.all(pending);
		if (!done) local.signal.throwIfAborted();
	} catch (error) {
		// A speculative /next failure also belongs after all earlier submits.
		if (!local.signal.aborted) await Promise.all(pending);
		if (!done) throw local.signal.reason ?? error;
	} finally {
		signal.removeEventListener("abort",stop);
		local.abort();
	}
}

export async function runDatabaseExport(target: DatabaseExportTarget, options: ExportOptions,
	signal: AbortSignal, onProgress: (value: ExportProgress) => void,
	destination?: {filename:string; saving:()=>void}) {
	const {format, threads, limit, plan} = options;
	if (!Number.isInteger(threads) || threads < 1 || threads > 6) throw new Error("最大线程数应为 1 到 6");
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("行数上限应为正整数");
	const processing = plan && processingFor(target,plan,limit);
	const url = apiUrl(`/databaseManager/connections/${encodeURIComponent(target.connectionId)}/export`);
	signal.throwIfAborted();
	// Always collect the job ID so a cancellation during startup can still release the job.
	const start = await request.post<{jobId: string; retained?:boolean; localSave?:boolean; submitNext?:boolean}>(url, {
		...target.input, format, threads, ...(processing ? {processing} : {}),
		// An empty result has no projection plan to carry the cap. Keep the original LIMIT/OFFSET intact.
		...(target.manualLimit && !plan && limit !== undefined ? {outputLimit: limit} : {}),
		...(!target.manualLimit && (!plan || plan.limitBy === "query") && limit !== undefined ? {limit} : {})
	}, {headers});
	if (!start.success || !start.result?.jobId) throw new Error(start.message || "创建导出任务失败");
	const job = `${url}/${encodeURIComponent(start.result.jobId)}`;
	const watch = start.result.retained === false && !isDesktopApp() ? new ExportWatch() : undefined;
	let sql: string | undefined;
	const controller = new AbortController();
	const cancel = () => controller.abort(signal.reason);
	signal.addEventListener("abort",cancel,{once:true});
	const poll = plan && !processing?.projection ? controller.signal : signal;
	try {
		signal.throwIfAborted();
		if (plan && !processing?.projection) {
			void pumpBatches(job,{...plan,source:target.input.source},threads,controller.signal,processExportBatch,start.result.submitNext)
				.catch(error => controller.abort(error));
		}
		while (true) {
			poll.throwIfAborted();
			signal.throwIfAborted();
			const response = await pollExport<ExportProgress>(`${job}/progress`, {
				...(sql ? {omitSql:true} : {}), ...(watch?.attach ? {attach:true} : {})
			},poll);
			signal.throwIfAborted();
			if (!response.success || !response.result) throw new Error(response.message || "获取导出进度失败");
			const progress = response.result;
			watch?.update(progress);
			sql ??= progress.sql;
			onProgress({...progress, sql});
			signal.throwIfAborted();
			if (progress.status === "done") {
				// JSON remains available for one-click import. Never send a local
				// filename to a remote service, including a desktop proxy.
				if (!destination || format === "json" || !start.result.localSave || !isLocalRunnerService())
					return await download(`${job}/download`, signal);
				destination.saving();
				const saved = await request.post<Pick<DownloadRecord, "name" | "id">>(`${job}/download`,
					{localFile:destination.filename}, {headers,timeout:0});
				if (!saved.success || !Number.isSafeInteger(saved.result?.id) || !saved.result?.name)
					throw Error(saved.message || "保存导出文件失败");
				if (isDesktopApp()) window.dispatchEvent(new CustomEvent("super-toolbox-download",{detail:saved.result}));
				return saved.result;
			}
			if (progress.status === "cancelled") throw new Error("导出已取消");
			if (progress.status !== "running") throw new Error(progress.message || "导出失败");
			await waitForPoll(poll);
		}
	} catch (error) {
		watch?.close();
		controller.abort(error);
		const reason = controller.signal.reason;
		await cancelExport(job, signal.aborted ? undefined : reason instanceof Error ? reason.message : String(reason));
		signal.throwIfAborted();
		throw controller.signal.reason;
	} finally {
		watch?.close();
		controller.abort();
		signal.removeEventListener("abort",cancel);
	}
}
