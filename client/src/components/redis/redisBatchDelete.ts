import type {DeleteTaskProgress, DeleteTaskRequest} from "../../http/redis.ts";
import type {RedisSelection} from "../../utils/redisSelection.ts";
import {runDeleteTask} from "./redisDeleteTask.ts";

export type BatchDeleteRow = {
	scope: string;
	label: string;
	status: "等待" | "删除中" | "已完成" | "失败" | "已停止" | "未执行";
	progress?: DeleteTaskProgress;
	error?: string;
};

export function parseDeleteLines(value: string) {
	return [...new Set(value.split(/\r?\n/).filter(line => line.trim()))];
}

export async function runBatchDelete(
	targets: BatchDeleteRow[],
	selection: RedisSelection | ((index: number) => RedisSelection),
	filter: string,
	request: (scope: string, body: DeleteTaskRequest) => Promise<DeleteTaskProgress>,
	shouldStop: () => boolean,
	report: (rows: BatchDeleteRow[]) => void
) {
	const rows = targets.slice();
	let next = 0;
	async function worker() {
		while (!shouldStop() && next < rows.length) {
			const index = next++;
			const {scope} = rows[index];
			function update(changes: Partial<BatchDeleteRow>) {
				rows[index] = {...rows[index], ...changes};
				report(rows.slice());
			}
			update({status: "删除中"});
			try {
				const rules = typeof selection === "function" ? selection(index) : selection;
				const result = await runDeleteTask(rules, filter, body => request(scope, body), shouldStop,
					progress => update({progress}));
				update({status: result.error ? "失败" : result.stopped ? "已停止" : "已完成", error: result.error});
			} catch (error) {
				update({status: "失败", error: error instanceof Error ? error.message : String(error)});
			}
		}
	}
	await Promise.all(Array.from({length: Math.min(3, rows.length)}, worker));
	return rows.map((row): BatchDeleteRow => row.status === "等待" ? {...row, status: "未执行"} : row);
}
