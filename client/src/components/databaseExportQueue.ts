import {filterSummary} from "./databaseTableFilter.ts";
import {createContext} from "react";
import {ExportCancelError, runDatabaseExport, type DatabaseExportTarget, type ExportOptions} from "../http/databaseExport.ts";
import type {saveDownload} from "../utils/saveDownload.ts";
import {canUseLocalExports, isDesktopApp} from "../http/apiBase.ts";
import defaultInstance from "../http/defaultInstance.ts";
import downloads, {type DownloadRecord} from "../http/appDownloads.ts";

type Stage = "running" | "downloading" | "saving" | "cancelling" | "cancelled" | "success" | "failed";
export type ExportTask = {
	id: number;
	filename: string;
	sql: string;
	filter?: string;
	rows: number;
	readRows?: number;
	filteredRows?: number;
	filterErrors?: number;
	transformErrors?: number;
	totalRows?: number | null;
	stage: Stage;
	file?: {format: ExportOptions["format"]; recordId: number; blob?: Blob};
	action?: "view" | "import";
	error?: string;
	exportFailure?: string;
	retryStop?: () => Promise<void>;
	stopExpired?: boolean;
	stopWarning?: string;
	unread?: boolean;
};

export function running(task: ExportTask) {
	return !["success", "failed", "cancelled"].includes(task.stage);
}

export function canClearExport(task: ExportTask) {
	return !running(task) && !task.retryStop && !task.action;
}

export function exportIndicator(tasks: ExportTask[]) {
	if (tasks.some(running)) return "running";
	if (tasks.some(task => task.unread && task.stage === "failed")) return "failed";
	if (tasks.some(task => task.unread && task.stage === "success")) return "success";
}

const quote = (value: string) => "`" + value.replaceAll("`", "``") + "`";

// One queue per signed-in database workspace. Only the toolbar subscribes to progress.
export class DatabaseExportQueue {
	private tasks: ExportTask[] = [];
	private active = new Map<number, AbortController>();
	private subscribers = new Set<() => void>();
	private nextId = 0;
	private viewing = false;
	private save: typeof saveDownload;

	constructor(save: typeof saveDownload) {
		this.save = save;
	}

	subscribe = (notify: () => void) => {
		this.subscribers.add(notify);
		return () => this.subscribers.delete(notify);
	};
	snapshot = () => this.tasks;

	private publish(tasks: ExportTask[]) {
		this.tasks = tasks;
		for (const notify of this.subscribers) notify();
	}

	setViewing(open: boolean) {
		this.viewing = open;
		if (open && this.tasks.some(t => t.unread)) {
			this.publish(this.tasks.map(t => t.unread ? {...t, unread: false} : t));
		}
	}

	clearFinished() {
		this.publish(this.tasks.filter(task => !canClearExport(task)));
	}

	async useFile(id: number, importJson?: (blob: Blob, filename: string) => Promise<void>) {
		const task = this.tasks.find(t => t.id === id);
		if (!canUseLocalExports() || !task?.file || task.action) return false;
		const {format, recordId, blob} = task.file;
		const setAction = (action?: ExportTask["action"]) =>
			this.publish(this.tasks.map(t => t.id === id ? {...t, action} : t));
		setAction(importJson ? "import" : "view");
		try {
			if (importJson) {
				if (format !== "json" || !blob) throw new Error("无法导入此文件");
				await importJson(blob, task.filename);
			} else {
				const res = isDesktopApp() ? await downloads.reveal(recordId) :
					await defaultInstance.post("/databaseManager/localExport/reveal", {id: recordId});
				if (!res.success) throw new Error(res.message || "无法定位文件");
			}
			return true;
		} finally {
			setAction();
		}
	}

	removeExpired(id: number) {
		this.publish(this.tasks.filter(t => !(t.id === id && t.stage === "failed" && t.retryStop && t.stopExpired)));
	}

	cancel(id: number) {
		const task = this.tasks.find(t => t.id === id);
		if (task?.stage === "failed" && task.retryStop) {
			const update = (patch: Partial<ExportTask>) => this.publish(this.tasks.map(t => t.id === id ? {...t, ...patch} : t));
			update({stage:"cancelling", error:task.exportFailure, stopExpired:undefined});
			void task.retryStop().then(
				() => update({stage:task.exportFailure ? "failed" : "cancelled", retryStop:undefined, unread:false}),
				error => update({stage:"failed", error:error instanceof Error ? error.message : "停止失败，请重试",
					stopExpired:error instanceof ExportCancelError && error.expired, unread:!this.viewing})
			);
			return;
		}
		if (task && (task.stage === "running" || task.stage === "downloading")) {
			this.publish(this.tasks.map(t => t.id === id ? {...t, stage: "cancelling", stopWarning:undefined} : t));
			this.active.get(id)?.abort();
		}
	}

	dispose() {
		for (const controller of this.active.values()) controller.abort();
		this.active.clear();
		this.tasks = [];
	}

	async start(target: DatabaseExportTarget, options: ExportOptions, filename: string) {
		const id = ++this.nextId;
		const controller = new AbortController();
		this.active.set(id, controller);
		const {signal} = controller;
		const {input} = target;
		const sql = input.source === "query" ? input.sql : `SELECT * FROM ${quote(input.database)}.${quote(input.table)}`;
		const filter = input.source === "table" ? filterSummary(input) : undefined;
		const task: ExportTask = {id, filename, sql, filter, rows: 0, stage: "running"};
		this.publish([task, ...this.tasks]);
		const update = (patch: Partial<ExportTask>) => {
			if (!this.active.has(id)) return;
			if (patch.stage !== "running") patch.stopWarning = undefined;
			const finished = patch.stage === "success" || patch.stage === "failed";
			if (finished) patch.unread = !this.viewing;
			let history = 0;
			this.publish(this.tasks.map(t => t.id === id ? {...t, ...patch} : t)
				.filter(t => !canClearExport(t) || t.unread || ++history <= 50));
		};
		try {
			const blob = await runDatabaseExport(target, options, signal, progress => {
				if (!signal.aborted) update({
					stopWarning:progress.stopWarning,
					readRows:progress.readRows, filteredRows:progress.filteredRows,
					filterErrors:progress.filterErrors, transformErrors:progress.transformErrors,
					rows: progress.rows, totalRows: progress.totalRows ?? (progress.status === "done" ? progress.rows : null),
					sql: progress.sql || sql, stage: progress.status === "done" ? "downloading" : "running"
				});
			}, {filename, saving:() => update({stage:"saving"})});
			if (!(blob instanceof Blob)) {
				update({stage:"success",filename:blob.name,file:{format:options.format,recordId:blob.id}});
				return;
			}
			signal.throwIfAborted();
			update({stage: "saving"});
			let record: Pick<DownloadRecord, "id" | "name"> | undefined;
			const result = await this.save(blob, filename, "database", saved => { record = saved; });
			if (result === "failed") throw new Error("保存文件失败，请检查下载目录后重试");
			// 直接随任务持有文件，清除、历史淘汰和销毁时一起释放。
			update({stage: "success", filename: record?.name ?? filename, file: record ? {
				format: options.format, recordId: record.id,
				blob: options.format === "json" ? blob : undefined
			} : undefined});
		} catch (error) {
			if (signal.aborted && error === signal.reason) update({stage: "cancelled"});
			else if (error instanceof ExportCancelError) {
				update({stage:"failed", retryStop:error.retry, stopExpired:error.expired, exportFailure:error.exportFailure, error:error.message});
			} else update({stage:"failed", error:error instanceof Error ? error.message : "导出失败"});
		} finally {
			this.active.delete(id);
		}
	}
}

export const DatabaseExportContext = createContext<DatabaseExportQueue | null>(null);
