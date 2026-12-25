import {createContext} from "react";
import {runDatabaseExport, type DatabaseExportTarget, type ExportOptions} from "../http/databaseExport.ts";
import type {saveDownload} from "../utils/saveDownload.ts";

type Stage = "running" | "downloading" | "saving" | "cancelling" | "cancelled" | "success" | "failed";
export type ExportTask = {
	id: number;
	filename: string;
	sql: string;
	filter?: string;
	rows: number;
	totalRows?: number | null;
	stage: Stage;
	error?: string;
	unread?: boolean;
};

export function running(task: ExportTask) {
	return !["success", "failed", "cancelled"].includes(task.stage);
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
		this.publish(this.tasks.filter(running));
	}

	cancel(id: number) {
		const task = this.tasks.find(t => t.id === id);
		if (task && (task.stage === "running" || task.stage === "downloading")) {
			this.publish(this.tasks.map(t => t.id === id ? {...t, stage: "cancelling"} : t));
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
		const filter = input.source === "table" && input.filterColumn && input.filter
			? `${input.filterColumn} 包含「${input.filter}」` : undefined;
		const task: ExportTask = {id, filename, sql, filter, rows: 0, stage: "running"};
		this.publish([task, ...this.tasks]);
		const update = (patch: Partial<ExportTask>) => {
			if (!this.active.has(id)) return;
			const finished = patch.stage === "success" || patch.stage === "failed";
			if (finished) patch.unread = !this.viewing;
			let history = 0;
			this.publish(this.tasks.map(t => t.id === id ? {...t, ...patch} : t)
				.filter(t => running(t) || t.unread || ++history <= 50));
		};
		try {
			const blob = await runDatabaseExport(target, options, signal, progress => {
				if (!signal.aborted) update({
					rows: progress.rows, totalRows: progress.totalRows ?? (progress.status === "done" ? progress.rows : null),
					sql: progress.sql || sql, stage: progress.status === "done" ? "downloading" : "running"
				});
			});
			signal.throwIfAborted();
			update({stage: "saving"});
			const result = await this.save(blob, filename);
			if (result === "failed") throw new Error("保存文件失败，请检查下载目录后重试");
			update({stage: "success"});
		} catch (error) {
			if (signal.aborted && error === signal.reason) update({stage: "cancelled"});
			else update({stage: "failed", error: error instanceof Error ? error.message : "导出失败"});
		} finally {
			this.active.delete(id);
		}
	}
}

export const DatabaseExportContext = createContext<DatabaseExportQueue | null>(null);
