import type {DeleteTaskProgress, DeleteTaskRequest} from "../../http/redis.ts";
import type {RedisSelection} from "../../utils/redisSelection.ts";

type Request = (body: DeleteTaskRequest) => Promise<DeleteTaskProgress>;

export async function runDeleteTask(selection: RedisSelection, filterPattern: string, request: Request,
	shouldStop: () => boolean, report: (value: DeleteTaskProgress) => void) {
	let latest = await request({action:"start", ...selection, filterPattern});
	const {taskId} = latest;
	if (!taskId) throw new Error("无法创建删除任务");
	report(latest);
	while (!latest.done && !latest.error) {
		const stop = shouldStop();
		try {
			latest = await request({action:stop ? "stop" : "step", taskId});
		} catch (error) {
			// A lost reply may follow a completed deletion. Never replay a step.
			if (!stop) {
				try {report(await request({action:"stop", taskId}));} catch { /* Keep the original failure. */ }
			}
			throw error;
		}
		report(latest);
		if (stop || latest.stopped) break;
	}
	return latest;
}
