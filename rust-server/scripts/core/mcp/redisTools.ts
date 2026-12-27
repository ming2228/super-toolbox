import {z} from "zod";
import {listRedisAccounts} from "../utils/redisAccountStore.js";
import {MAX_DELETE_TASKS} from "../utils/redisDeleteTask.js";
import {BATCH_MAX_DELETES, BATCH_MAX_TARGETS, BATCH_MAX_WRITES} from "../utils/redisBatch.js";
import * as redis from "../utils/redisService.js";
import {requireVaultUnlocked} from "../utils/vaultService.js";
import {identifier, type RegisterMcpTool} from "./tools.js";

const connectionId = identifier.refine((id) => !id.includes("::db:"), "请使用连接 ID 并单独指定 DB");
const target = z.object({connectionId, db: z.number().int().nonnegative()});
const redisKey = z.string().min(1).max(1024);
const cursor = z.string().regex(/^\d{1,20}$/).default("0");
const scanOptions = {
	pattern: z.string().max(1024).default("*"),
	count: z.number().int().min(1).max(100).default(50)
};
const taskTarget = target.extend({taskId: z.string().min(1).max(128)}).strict();
const tasks = z.object({tasks: z.array(taskTarget).min(1).max(MAX_DELETE_TASKS)}).strict();
const batchWrite = z.object({
	key: redisKey, type: z.enum(["string", "hash", "list", "set", "zset"]),
	value: z.json(), ttl: z.number().int().min(0).max(2_147_483_647).optional()
});

function scope(input: z.output<typeof target>): string {
	requireVaultUnlocked();
	return `${input.connectionId}::db:${input.db}`;
}

function checkTargets(targets: z.output<typeof target>[]) {
	if (new Set(targets.map(scope)).size !== targets.length) throw new Error("请勿重复指定同一连接和 DB");
}

export function registerRedisTools(tool: RegisterMcpTool, scopes: readonly string[], keyId: string) {
	const listConnections = () => {
		requireVaultUnlocked();
		return {connections: listRedisAccounts().map(({id, name, db, keyDelimiter}) => ({id, name, db, keyDelimiter}))};
	};
	const canWrite = scopes.includes("redis.write");
	const canDelete = scopes.includes("redis.delete");
	const discoveryPermission = scopes.includes("redis.read") ? "redis.read" : canWrite ? "redis.write" : "redis.delete";
	tool(discoveryPermission, "redis_list_connections", "列出已保存的 Redis 连接 ID、名称和默认 DB。",
		z.object({}), listConnections);
	tool("redis.read", "redis_overview", "读取 Redis 概览、DB 数量（无权限时可能为空）和非空 DB 统计。",
		z.object({connectionId}), (input) => {
			requireVaultUnlocked();
			return redis.getOverview(input.connectionId);
		});
	const largeScan = "大结果用 redis_scan_read 按 nextOffset 读完并拼接 base64，解码 JSON 后再用 cursor 续扫。";
	tool("redis.read", "redis_scan_keys", "在指定连接与 DB 中按模式 SCAN。count 是 Redis 的批大小提示，使用返回的 cursor 继续查询。"+largeScan,
		target.extend({...scanOptions, cursor}),
		(input) => redis.scanKeyPage(scope(input), input.pattern, input.cursor, input.count));
	tool("redis.read", "redis_scan_dbs", "每个目标各扫描一页。按连接和 DB 保留独立 cursor，仅对 hasMore 为真的库继续。count 是每库提示。"+largeScan,
		z.object({...scanOptions, targets: z.array(target.extend({cursor})).min(1).max(BATCH_MAX_TARGETS)}),
		async ({targets, pattern, count}) => {
			checkTargets(targets);
			const results = [];
			for (const {connectionId, db, cursor} of targets) {
				try {
					const page = await redis.scanKeyPage(scope({connectionId, db}), pattern, cursor, count);
					results.push({connectionId, db, ...page});
				} catch (error) {
					results.push({connectionId, db, error: error instanceof Error ? error.message : "扫描失败"});
				}
			}
			return {results};
		});
	tool("redis.read", "redis_read_key", "读取 Redis Key 的值、数据类型和 TTL。",
		target.extend({key: redisKey}),
		(input) => redis.getKeyDetail(scope(input), input.key));
	tool("redis.delete", "redis_delete_key", "删除指定连接与 DB 的一个 Redis Key。",
		target.extend({key: redisKey}), async (input) => {
			await redis.deleteKey(scope(input), input.key);
			return {deleted: 1, key: input.key};
		}, "destructive");
	tool("redis.delete", "redis_delete_folder", "按现有 Redis 分隔符删除指定文件夹内的 Key，支持附加过滤模式。",
		target.extend({
			prefixPath: z.array(z.string().min(1).max(1024)).min(1).max(32),
			filterPattern: z.string().max(1024).optional()
		}), (input) => redis.deleteKeysByFolderPrefix(scope(input), input), "destructive");
	tool("redis.delete", "redis_delete_start",
		"为每个目标创建独立任务，暂不删除。prefixes 按原文前缀匹配，folders 按连接分隔符匹配。精确 Key 和更深层文件夹优先，selected=false 排除。filterPattern 限定范围。使用 redis_delete_step 推进，闲置 10 分钟过期。",
		z.object({
			targets: z.array(target.strict()).min(1).max(MAX_DELETE_TASKS),
			prefixes: z.array(redisKey).max(BATCH_MAX_DELETES).optional(),
			folders: z.array(z.strictObject({path: z.array(redisKey).min(1).max(32), selected: z.boolean()})).max(BATCH_MAX_DELETES).optional(),
			keys: z.array(z.strictObject({key: redisKey, selected: z.boolean()})).max(BATCH_MAX_DELETES).optional(),
			filterPattern: z.string().max(1024).optional()
		}).strict(), async ({targets, ...selection}) => {
			checkTargets(targets);
			const results = [];
			try {
				for (const item of targets) {
					const state = await redis.runDeleteTask(scope(item), {action:"start", ...selection}, keyId);
					results.push({...item, ...state});
				}
			} catch (error) {
				for (const item of results) await redis.runDeleteTask(scope(item), {action:"stop", taskId:item.taskId}, keyId);
				throw error;
			}
			return {results};
		}, "destructive");
	for (const [action, description] of [
		["step", "每个任务各执行一批删除。仅继续 done=false 的任务，失败或停止后不重试。"],
		["progress", "查询进行中的删除任务进度，不推进删除，也不延长有效期。"],
		["stop", "停止进行中的删除任务并返回最终进度。已删除的 Key 无法恢复。"]
	] as const) {
		tool("redis.delete", "redis_delete_" + action, description + " 传入创建时返回的 connectionId、db 和 taskId。",
			tasks, async ({tasks}) => {
				checkTargets(tasks);
				const results = [];
				for (const item of tasks) {
					try {
						const state = await redis.runDeleteTask(scope(item), {action, taskId:item.taskId}, keyId);
						results.push({...item, ...state});
					} catch (error) {
						results.push({...item, error:error instanceof Error ? error.message : "任务不可用"});
					}
				}
				return {results};
			}, action === "progress" ? "read" : action === "stop" ? "write" : "destructive");
	}
	tool(canWrite ? "redis.write" : "redis.delete", "redis_batch",
		"对一个或多个已配置的 Redis 连接与 DB 批量写入或删除。返回每个目标的结果和类型冲突。每种操作需对应权限。",
		z.object({
			targets: z.array(target).min(1).max(BATCH_MAX_TARGETS),
			deletes: z.array(redisKey).max(BATCH_MAX_DELETES).default([]),
			writes: z.array(batchWrite).max(BATCH_MAX_WRITES).default([])
		}),
		async (input) => {
			if ((input.deletes.length && !canDelete) || (input.writes.length && !canWrite)) {
				throw new Error("当前 MCP 密钥缺少此次批量操作所需的 Redis 写入或删除权限");
			}
			requireVaultUnlocked();
			const {results, mismatches} = await redis.executeBatch(input);
			return {
				results: results.map(({connectionId, db, deleted, written, errors}) => ({
					connectionId, db, deleted: deleted.length, written: written.length, errorCount: errors.length,
					errors: errors.slice(0, 10)
				})),
				mismatchCount: mismatches.length,
				mismatches: mismatches.slice(0, 50)
			};
		}, "destructive");
}
