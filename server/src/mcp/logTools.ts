import {Worker} from "node:worker_threads";
import {z} from "zod";
import {listMcpLogDirectories} from "../utils/mcpSettingsStore.js";
import {identifier, type RegisterMcpTool} from "./tools.js";

const searchScope = {directoryId: identifier, path: z.string().max(4096).default("")};
const limit = z.number().int().min(1).max(100).default(25);
const TIME_LIMIT_MS = 60_000;
let activeWorkers = 0;

type Operation = "listFiles" | "search" | "readLines" | "locate";

async function runLogTask(
	operation: Operation, directoryId: string, path: string,
	options: Record<string, unknown>, signal: AbortSignal
): Promise<unknown> {
	const root = listMcpLogDirectories().find((item) => item.id === directoryId);
	if (!root) throw new Error("日志目录未授权，请先在 MCP 设置中添加目录");
	if (activeWorkers >= 3) throw new Error("有多个日志任务正在执行，请稍后重试");
	signal.throwIfAborted();
	const worker = new Worker(new URL("./logWorker.mjs", import.meta.url), {
		workerData: {root: root.path, path, operation, options}, execArgv: []
	});
	activeWorkers += 1;
	let timer: NodeJS.Timeout | undefined;
	let abort: (() => void) | undefined;
	try {
		return await new Promise((resolve, reject) => {
			timer = setTimeout(() => reject(new Error("日志任务超时，请指定更小的文件或子目录")), TIME_LIMIT_MS);
			abort = () => reject(new Error("日志任务已取消"));
			signal.addEventListener("abort", abort, {once: true});
			worker.once("message", (message: {result?: unknown; error?: string}) => {
				if (message.error) reject(new Error(message.error));
				else resolve(message.result);
			});
			worker.once("error", () => reject(new Error("日志读取线程异常")));
			worker.once("exit", () => reject(new Error("日志读取线程提前结束")));
		});
	} finally {
		clearTimeout(timer);
		if (abort) signal.removeEventListener("abort", abort);
		await worker.terminate();
		activeWorkers -= 1;
	}
}

function timeWindow(input: string, minutes: number) {
	const match = /^(\d{4})([-/])(\d{2})\2(\d{2})(?: (\d{2}):(\d{2}))?$/.exec(input.trim());
	if (!match) throw new Error("请输入 yyyy-MM-dd 或 yyyy-MM-dd HH:mm，也支持斜杠日期");
	const [, year, , month, day, hour = "0", minute = "0"] = match;
	const date = new Date(0);
	date.setUTCFullYear(+year, +month - 1, +day);
	if (date.getUTCMonth() !== +month - 1 || date.getUTCDate() !== +day || +hour > 23 || +minute > 59) {
		throw new Error("时间或日期无效");
	}
	if (match[5] === undefined) {
		const start = date.getTime();
		return {start, end: start + 86_400_000 - 1, center: null};
	}
	const center = date.setUTCHours(+hour, +minute, 0, 0);
	const range = minutes * 60_000;
	return {start: center - range, end: center + range, center};
}

export function registerLogTools(tool: RegisterMcpTool) {
	tool("logs.read", "log_list_directories", "列出 MCP 设置中授权的日志目录 ID 和名称。",
		z.object({}), () => ({
			directories: listMcpLogDirectories().map(({id, name}) => ({id, name}))
		}));
	tool("logs.read", "log_list_files", "在授权目录或其子目录中列出 .txt/.log 文件的相对路径。",
		z.object({...searchScope, limit}),
		({directoryId, path, limit}, signal) => runLogTask("listFiles", directoryId, path, {limit}, signal));
	tool("logs.read", "log_search", "在授权目录或单个日志文件中搜索文本或正则，返回文件、行号和匹配片段。",
		z.object({...searchScope, query: z.string().min(1).max(1000), regex: z.boolean().default(false),
			caseSensitive: z.boolean().default(false), limit}),
		({directoryId, path, ...options}, signal) => runLogTask("search", directoryId, path, options, signal));
	tool("logs.read", "log_read_lines", "根据日志文件相对路径和起始行号读取上下文，行号从 1 开始。",
		z.object({...searchScope, path: z.string().min(1).max(4096), startLine: z.number().int().positive(),
			lineCount: z.number().int().min(1).max(30).default(15)}),
		({directoryId, path, ...options}, signal) => runLogTask("readLines", directoryId, path, options, signal));
	tool("logs.read", "log_locate_time", "定位距离输入时间最近的 10 条日志，默认前后 5 分钟。仅输入日期时查找整天。",
		z.object({...searchScope, time: z.string().min(1).max(32),
			rangeMinutes: z.number().int().min(0).max(1440).default(5)}),
		({directoryId, path, time, rangeMinutes}, signal) =>
			runLogTask("locate", directoryId, path, timeWindow(time, rangeMinutes), signal));
}
