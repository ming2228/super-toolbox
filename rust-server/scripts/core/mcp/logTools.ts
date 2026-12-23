import {readLogs} from "../../storage/native.js";
import {z} from "zod";
import {listMcpLogDirectories} from "../utils/mcpSettingsStore.js";
import {identifier, type RegisterMcpTool} from "./tools.js";

const searchScope = {directoryId: identifier, path: z.string().max(4096).default("")};
const limit = z.number().int().min(1).max(100).default(25);

type Operation = "listFiles" | "search" | "readLines" | "locate";

async function runLogTask(
	operation: Operation, directoryId: string, path: string,
	options: Record<string, unknown>
): Promise<unknown> {
	const root = listMcpLogDirectories().find((item) => item.id === directoryId);
	if (!root) throw new Error("目录未授权，请由 root 在服务端设置中添加授权访问目录");
	return readLogs({root: root.path, path, operation, options});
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
	tool("logs.read", "log_list_directories", "列出服务端设置中的授权访问目录 ID 和名称。",
		z.object({}), () => ({
			directories: listMcpLogDirectories().map(({id, name}) => ({id, name}))
		}));
	tool("logs.read", "log_list_files", "在授权目录或其子目录中列出 .txt/.log 文件的相对路径。",
		z.object({...searchScope, limit}),
		({directoryId, path, limit}) => runLogTask("listFiles", directoryId, path, {limit}));
	tool("logs.read", "log_search", "在授权目录或单个日志文件中搜索文本或正则，返回文件、行号和匹配片段。",
		z.object({...searchScope, query: z.string().min(1).max(1000), regex: z.boolean().default(false),
			caseSensitive: z.boolean().default(false), limit}),
		({directoryId, path, ...options}) => runLogTask("search", directoryId, path, options));
	tool("logs.read", "log_read_lines", "根据日志文件相对路径和起始行号读取上下文，行号从 1 开始。",
		z.object({...searchScope, path: z.string().min(1).max(4096), startLine: z.number().int().positive(),
			lineCount: z.number().int().min(1).max(30).default(15)}),
		({directoryId, path, ...options}) => runLogTask("readLines", directoryId, path, options));
	tool("logs.read", "log_locate_time", "定位距离输入时间最近的 10 条日志，默认前后 5 分钟。仅输入日期时查找整天。",
		z.object({...searchScope, time: z.string().min(1).max(32),
			rangeMinutes: z.number().int().min(0).max(1440).default(5)}),
		({directoryId, path, time, rangeMinutes}) =>
			runLogTask("locate", directoryId, path, timeWindow(time, rangeMinutes)));
}
