import {rankLogTimeCandidates, type LogScanTask, type LogScanResult, type LogPreviewBlock, type LogPreviewLine, type LogProgress, type LogQuery, type LogSearch, type LogSearchRow, type LogTimeCandidate} from "./logAnalyzer";
import LogWorkerScript from "../workers/logAnalyzer.worker?worker&inline";

const LOG_WORKER_COUNT = Math.min(6, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));

type LogMethods = {
	scanChunk: {args: [task: LogScanTask]; result: LogScanResult};
	previewTotal: {args: [fileId: number]; result: number};
	previewHead: {args: [fileId: number, query?: LogQuery]; result: LogPreviewBlock};
	previewBlock: {args: [fileId: number, block: number, query?: LogQuery]; result: LogPreviewBlock};
	previewSegment: {args: [fileId: number, number: number, segment: number, query?: LogQuery]; result: LogPreviewLine};
	search: {args: [fileIds: number[], query: LogQuery]; result: LogSearch};
	searchRows: {args: [search: LogSearch, offset: number, limit: number]; result: LogSearchRow[]};
	locate: {args: [fileIds: number[], input: string, rangeMinutes: number | null]; result: LogTimeCandidate[]};
};

type Method = keyof LogMethods;
export type LogWorkerRequest = {files: File[]; directory: FileSystemDirectoryHandle; width: number} | {
	[K in Method]: {id: number; method: K; args: LogMethods[K]["args"]};
}[Method];
export type LogScanRequest = {task: LogScanTask; port: MessagePort};
export type LogScanReply = {result: LogScanResult} | {error: string};
export type LogWorkerResponse = {id: number} & (
	{progress: number} | {error: string} | {result: unknown}
);

type PendingRequest = {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	progress?: LogProgress;
};

class LogWorker {
	private readonly worker: Worker;
	private readonly pending = new Map<number, PendingRequest>();
	private nextId = 0;
	private error?: Error;

	constructor(files: File[], directory: FileSystemDirectoryHandle, dispatch: (task: LogScanTask) => Promise<LogScanResult>) {
		// Keep the worker matched to the page even when a rebuild replaces the assets on disk.
		this.worker = new LogWorkerScript();
		this.worker.onmessage = ({data}: MessageEvent<LogWorkerResponse | LogScanRequest>) => {
			if ("task" in data) {
				const reply = (message: LogScanReply) => {
					data.port.postMessage(message);
					data.port.close();
				};
				void dispatch(data.task).then(result => reply({result}), error => reply({error: String(error.message ?? error)}));
				return;
			}
			const request = this.pending.get(data.id);
			if (!request) return;
			if ("progress" in data) {
				request.progress?.(data.progress);
				return;
			}
			this.pending.delete(data.id);
			if ("error" in data) request.reject(new Error(data.error));
			else request.resolve(data.result);
		};
		this.worker.onerror = () => this.close(new Error("日志读取线程已中断，请刷新页面后重新打开文件"));
		try {
			this.worker.postMessage({files, directory, width: LOG_WORKER_COUNT} satisfies LogWorkerRequest);
		} catch (error) {
			this.worker.terminate();
			throw error;
		}
	}

	request<K extends Method>(
		method: K,
		args: LogMethods[K]["args"],
		progress?: LogProgress,
	): Promise<LogMethods[K]["result"]> {
		if (this.error) return Promise.reject(this.error);
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, {resolve: value => resolve(value as LogMethods[K]["result"]), reject, progress});
			try {
				this.worker.postMessage({id, method, args});
			} catch (error) {
				this.pending.delete(id);
				reject(error);
			}
		});
	}

	close(error: Error = new DOMException("日志读取已停止", "AbortError")) {
		this.error = error;
		this.worker.terminate();
		for (const request of this.pending.values()) request.reject(error);
		this.pending.clear();
	}
}

export class LogAnalyzerWorker {
	private readonly files: File[];
	private readonly directory: FileSystemDirectoryHandle;
	private readonly slots = new Map<number, LogWorker>();
	private readonly assignment: number[];
	private closed = false;
	private readonly freeSlots = Array.from({length: LOG_WORKER_COUNT}, (_, slot) => slot);
	private readonly waiting: ((slot: number) => void)[] = [];

	private async dispatch(task: LogScanTask): Promise<LogScanResult> {
		const slot = this.freeSlots.shift() ?? await new Promise<number>(resolve => this.waiting.push(resolve));
		try {
			return await this.worker(slot).request("scanChunk", [task]);
		} finally {
			const next = this.waiting.shift();
			if (next) next(slot);
			else this.freeSlots.push(slot);
		}
	}

	constructor(files: File[], directory: FileSystemDirectoryHandle) {
		this.files = files;
		this.directory = directory;
		this.assignment = new Array<number>(files.length);
		const loads = new Array<number>(Math.min(LOG_WORKER_COUNT, files.length)).fill(0);
		const largestFirst = files.map((file, id) => ({id, size: file.size})).sort((a, b) => b.size - a.size);
		// Stable assignment lets later requests reuse each worker's page and MD5 indexes.
		for (const {id, size} of largestFirst) {
			const slot = loads.indexOf(Math.min(...loads));
			loads[slot] += Math.max(size, 1);
			this.assignment[id] = slot;
		}
	}

	private worker(slot: number): LogWorker {
		if (this.closed) throw new DOMException("日志读取已停止", "AbortError");
		let worker = this.slots.get(slot);
		if (!worker) {
			worker = new LogWorker(this.files, this.directory, task => this.dispatch(task));
			this.slots.set(slot, worker);
		}
		return worker;
	}

	private async runChunks<T>(
		fileIds: number[],
		run: (worker: LogWorker, ids: number[], report: LogProgress) => Promise<T>,
		progress?: LogProgress,
	): Promise<T[]> {
		const chunks = new Map<number, {ids: number[]; bytes: number; percent: number}>();
		for (const id of fileIds) {
			const slot = this.assignment[id];
			let chunk = chunks.get(slot);
			if (!chunk) {
				chunk = {ids: [], bytes: 0, percent: 0};
				chunks.set(slot, chunk);
			}
			chunk.ids.push(id);
			chunk.bytes += Math.max(1, this.files[id].size);
		}
		const allChunks = [...chunks.values()];
		const totalBytes = allChunks.reduce((sum, chunk) => sum + chunk.bytes, 0);
		let lastPercent = -1;
		const results = await Promise.allSettled([...chunks].map(async ([slot, chunk]) => {
			return run(this.worker(slot), chunk.ids, percent => {
				chunk.percent = percent;
				const totalPercent = Math.floor(allChunks.reduce((sum, item) => sum + item.bytes * item.percent, 0) / totalBytes);
				if (totalPercent !== lastPercent) {
					lastPercent = totalPercent;
					progress?.(totalPercent);
				}
			});
		}));
		return results.map(result => {
			if (result.status === "rejected") throw result.reason;
			return result.value;
		});
	}

	async previewTotal(fileId: number): Promise<number> {
		return this.worker(this.assignment[fileId]).request("previewTotal", [fileId]);
	}

	async previewHead(fileId: number, query?: LogQuery): Promise<LogPreviewBlock> {
		return this.worker(this.assignment[fileId]).request("previewHead", [fileId, query]);
	}

	async previewBlock(fileId: number, block: number, query?: LogQuery): Promise<LogPreviewBlock> {
		return this.worker(this.assignment[fileId]).request("previewBlock", [fileId, block, query]);
	}

	async previewSegment(fileId: number, number: number, segment: number, query?: LogQuery): Promise<LogPreviewLine> {
		return this.worker(this.assignment[fileId]).request("previewSegment", [fileId, number, segment, query]);
	}

	async search(fileIds: number[], query: LogQuery, progress?: LogProgress): Promise<LogSearch> {
		const parts = await this.runChunks(fileIds, (worker, ids, report) => worker.request("search", [ids, query], report), progress);
		return {
			query,
			files: parts.flatMap(part => part.files).sort((a, b) => a.fileId - b.fileId),
			total: parts.reduce((sum, part) => sum + part.total, 0),
			cachedFiles: parts.reduce((sum, part) => sum + part.cachedFiles, 0),
		};
	}

	async searchRows(search: LogSearch, offset: number, limit: number): Promise<LogSearchRow[]> {
		let remaining = offset;
		const rows: LogSearchRow[] = [];
		for (const file of search.files) {
			if (remaining >= file.count) {
				remaining -= file.count;
				continue;
			}
			// A result page can cross owners. Keep each file's index on its original worker.
			const worker = this.worker(this.assignment[file.fileId]);
			const part = await worker.request("searchRows", [{...search, files: [file]}, remaining, limit - rows.length]);
			rows.push(...part);
			if (rows.length >= limit) break;
			remaining = 0;
		}
		return rows;
	}

	async locate(fileIds: number[], input: string, rangeMinutes: number | null, progress?: LogProgress): Promise<LogTimeCandidate[]> {
		const parts = await this.runChunks(fileIds, (worker, ids, report) => worker.request("locate", [ids, input, rangeMinutes], report), progress);
		return rankLogTimeCandidates(parts.flat());
	}

	close() {
		this.closed = true;
		for (const worker of this.slots.values()) worker.close();
		this.slots.clear();
	}
}
