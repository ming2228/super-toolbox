import {z} from "zod";
import {listRedisAccounts} from "../utils/redisAccountStore.js";
import {BATCH_MAX_DELETES, BATCH_MAX_TARGETS, BATCH_MAX_WRITES} from "../utils/redisBatch.js";
import * as redis from "../utils/redisService.js";
import {requireVaultUnlocked} from "../utils/vaultService.js";
import {identifier, type RegisterMcpTool} from "./tools.js";

const connectionId = identifier.refine((id) => !id.includes("::db:"), "请使用连接 ID 并单独指定 DB");
const target = z.object({connectionId, db: z.number().int().nonnegative()});
const redisKey = z.string().min(1).max(1024);
const batchWrite = z.object({
	key: redisKey, type: z.enum(["string", "hash", "list", "set", "zset"]),
	value: z.json(), ttl: z.number().int().min(0).max(2_147_483_647).optional()
});

function scope(input: z.output<typeof target>): string {
	requireVaultUnlocked();
	return `${input.connectionId}::db:${input.db}`;
}

export function registerRedisTools(tool: RegisterMcpTool, scopes: readonly string[]) {
	const listConnections = () => {
		requireVaultUnlocked();
		return {connections: listRedisAccounts().map(({id, name, db, keyDelimiter}) => ({id, name, db, keyDelimiter}))};
	};
	const canWrite = scopes.includes("redis.write");
	const canDelete = scopes.includes("redis.delete");
	const discoveryPermission = scopes.includes("redis.read") ? "redis.read" : canWrite ? "redis.write" : "redis.delete";
	tool(discoveryPermission, "redis_list_connections", "列出已保存的 Redis 连接 ID、名称和默认 DB。",
		z.object({}), listConnections);
	tool("redis.read", "redis_scan_keys", "在指定连接与 DB 中按模式 SCAN。count 是 Redis 的批大小提示，使用返回的 cursor 继续查询。",
		target.extend({
			pattern: z.string().max(1024).default("*"),
			cursor: z.string().regex(/^\d{1,20}$/).default("0"),
			count: z.number().int().min(1).max(100).default(50)
		}),
		(input) => redis.scanKeyPage(scope(input), input.pattern, input.cursor, input.count));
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
