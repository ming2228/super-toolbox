import type {DatabaseQuery, DatabaseQueryReplay} from "../../../shared/databaseManager.ts";
import {apiUrl} from "./apiBase.ts";
import request from "./defaultInstance.ts";
import raw from "./rawInstance.ts";

type ExportSource =
	| ({source: "query"; batchId: string} & Omit<DatabaseQueryReplay, "page">)
	| ({source: "table"; session: string; database: string; table: string} & Pick<DatabaseQuery, "filterColumn" | "filter">);

export type DatabaseExportTarget = {
	connectionId: string;
	name: string;
	input: ExportSource;
	manualLimit?: boolean;
};
export type ExportOptions = {format: "xlsx" | "csv" | "json"; threads: number; limit?: number};
export type ExportProgress = {
	status: "running" | "done" | "failed" | "cancelled";
	rows: number;
	totalRows?: number | null;
	sql?: string;
	elapsedMs: number;
	message?: string;
};

const headers = {"X-Node-Tools-Database": "1"};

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

export async function runDatabaseExport(target: DatabaseExportTarget, options: ExportOptions,
	signal: AbortSignal, onProgress: (value: ExportProgress) => void) {
	const {format, threads, limit} = options;
	if (!Number.isInteger(threads) || threads < 1 || threads > 6) throw new Error("线程数应为 1 到 6");
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("行数上限应为正整数");
	const url = apiUrl(`/databaseManager/connections/${encodeURIComponent(target.connectionId)}/export`);
	signal.throwIfAborted();
	// Always collect the job ID so a cancellation during startup can still release the job.
	const start = await request.post<{jobId: string}>(url, {
		...target.input, format, threads, ...(!target.manualLimit && limit !== undefined ? {limit} : {})
	}, {headers});
	if (!start.success || !start.result?.jobId) throw new Error(start.message || "创建导出任务失败");
	const job = `${url}/${encodeURIComponent(start.result.jobId)}`;
	let sql: string | undefined;
	try {
		while (true) {
			signal.throwIfAborted();
			const response = await request.post<ExportProgress>(`${job}/progress`, sql ? {omitSql: true} : {}, {headers, signal});
			signal.throwIfAborted();
			if (!response.success || !response.result) throw new Error(response.message || "获取导出进度失败");
			const progress = response.result;
			sql ??= progress.sql;
			onProgress({...progress, sql});
			signal.throwIfAborted();
			if (progress.status === "done") return await download(`${job}/download`, signal);
			if (progress.status === "cancelled") throw new Error("导出已取消");
			if (progress.status !== "running") throw new Error(progress.message || "导出失败");
			await waitForPoll(signal);
		}
	} catch (error) {
		const cancelled = await request.post<null>(`${job}/cancel`, {}, {headers, timeout: signal.aborted ? 0 : 10000});
		if (signal.aborted && !cancelled.success) throw new Error(`无法确认导出已取消，${cancelled.message}`);
		signal.throwIfAborted();
		throw error;
	}
}
