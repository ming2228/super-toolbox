import {randomId} from "./randomId.ts";
import http from "../http/defaultInstance";
import type {LogPreviewBlock, LogPreviewLine, LogProgress, LogQuery, LogSearch, LogSearchRow, LogTimeCandidate} from "./logAnalyzer";
import type {LogAnalyzerWorker} from "./logAnalyzerWorker";
import Highlight from "../workers/logHighlight.worker?worker&inline";

export type LogEngine = Pick<LogAnalyzerWorker, keyof LogAnalyzerWorker>;
export type DesktopSource = {
	native: string;
	mode: "file" | "directory";
	label: string;
	entries: {path: string; file: {size: number}}[];
};
class ConnectionError extends Error {}
const abort = () => new DOMException("日志读取已停止", "AbortError");

async function request<T>(method: string, params: object, timeout = 60000): Promise<T> {
	const res = await http.post<T>("/desktopLogs", {method, ...params}, {timeout});
	if (!res.success && res.code >= 500) throw new ConnectionError(res.message);
	if (!res.success) throw new Error(res.message || "日志读取失败");
	return res.result;
}

export async function pickDesktopLogs(directory: boolean) {
	const source = await request<DesktopSource | null>("open", {directory}, 0);
	if (!source) throw abort();
	return source;
}

export function clearDesktopLogs(source: string) {
	return request<{source: DesktopSource; removed: number}>("clear", {source});
}

export function releaseDesktopLogs(source: string) {
	void request("close", {source}).catch(() => {});
}

export class DesktopLogs implements LogEngine {
	private readonly source: string;
	private job?: string;
	private closed = false;
	private formatter?: Worker;
	private sequence = 0;
	private readonly pending = new Map<number, {resolve: (result: unknown) => void; reject: (error: Error) => void}>();

	constructor(source: string) {
		this.source = source;
	}

	private async call<T>(method: string, params: object) {
		if (this.closed) throw abort();
		const value = await request<T>(method, {source: this.source, ...params}, method === "total" ? 0 : 60000);
		if (this.closed) throw abort();
		return value;
	}

	private async run<T>(method: string, params: object, progress?: LogProgress): Promise<T> {
		const job = randomId();
		this.job = job;
		try {
			await request(method, {source: this.source, job, ...params});
			if (this.closed) {
				void request("cancel", {source: this.source, job}).catch(() => {});
				throw abort();
			}
			type Status = {done: boolean; percent: number; value: T};
			let failures = 0;
			for (;;) {
				let state: Status;
				try {
					state = await this.call<Status>("status", {job});
					failures = 0;
				} catch (error) {
					// A suspended WebView may lose its in-flight status request.
					// Retry the same task, never start a second scan.
					if (!(error instanceof ConnectionError) || this.closed) throw error;
					await new Promise(resolve => setTimeout(resolve, Math.min(5000, 500 * ++failures)));
					continue;
				}
				progress?.(state.percent);
				if (state.done) return state.value;
				// Polling only observes the task. Suspension never gates the scan.
				await new Promise(resolve => setTimeout(resolve, document.hidden ? 2000 : 300));
			}
		} catch (error) {
			if (this.closed) throw abort();
			throw error;
		} finally {
			if (this.job === job) this.job = undefined;
		}
	}

	search(fileIds: number[], query: LogQuery, progress?: LogProgress) {
		return this.run<LogSearch>("search", {fileIds, query}, progress);
	}

	locate(fileIds: number[], input: string, rangeMinutes: number | null, progress?: LogProgress) {
		return this.run<LogTimeCandidate[]>("locate", {fileIds, input, rangeMinutes}, progress);
	}

	private format<T extends LogPreviewLine>(rows: T[], query?: LogQuery): Promise<T[]> {
		if (!query || !rows.length) return Promise.resolve(rows);
		if (!this.formatter) {
			this.formatter = new Highlight();
			this.formatter.onmessage = ({data}) => {
				const pending = this.pending.get(data.id);
				if (!pending) return;
				this.pending.delete(data.id);
				if (data.error) pending.reject(new Error(data.error));
				else pending.resolve(data.result);
			};
			this.formatter.onerror = () => this.stopFormatter(new Error("日志高亮处理失败"));
		}
		const id = ++this.sequence;
		return new Promise((resolve, reject) => {
			this.pending.set(id, {resolve: result => resolve(result as T[]), reject});
			this.formatter!.postMessage({id, query, rows});
		});
	}

	async searchRows(search: LogSearch, offset: number, limit: number) {
		if (!search.total) return [];
		const rows = await this.call<LogSearchRow[]>("rows", {job: search.files[0].digest, offset, limit});
		return this.format(rows, search.query);
	}

	previewTotal(fileId: number) {
		return this.call<number>("total", {fileId});
	}

	previewHead(fileId: number, query?: LogQuery) {
		return this.previewBlock(fileId, 1, query);
	}

	async previewBlock(fileId: number, block: number, query?: LogQuery) {
		const result = await this.call<LogPreviewBlock>("block", {fileId, block});
		return {block, lines: await this.format(result.lines, query)};
	}

	async previewSegment(fileId: number, number: number, segment: number, query?: LogQuery) {
		const line = await this.call<LogPreviewLine>("segment", {fileId, number, segment});
		return (await this.format([line], query))[0];
	}

	private stopFormatter(error: Error) {
		this.formatter?.terminate();
		this.formatter = undefined;
		for (const {reject} of this.pending.values()) reject(error);
		this.pending.clear();
	}

	close() {
		this.closed = true;
		this.stopFormatter(abort());
		if (this.job) void request("cancel", {source: this.source, job: this.job}).catch(() => {});
	}
}
