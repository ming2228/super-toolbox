import {randomBytes} from "node:crypto";
import {z} from "zod";
import {MCP_DATABASE_PERMISSIONS} from "../../../shared/mcpPermissions.js";
import {getEnabledMcpPermissions} from "../utils/mcpSettingsStore.js";
import {listMysqlConns} from "../utils/mysqlConnStore.js";
import {authorizeMcpMysqlBatch, parseMcpMysqlBatch} from "../utils/mysqlMcpPolicy.js";
import {databaseError, type MysqlWorkbench} from "../utils/mysqlWorkbench.js";
import {requireVaultUnlocked} from "../utils/vaultService.js";
import {identifier, type RegisterMcpTool} from "./tools.js";

const sessionId = z.string().regex(/^[a-f0-9]{32}$/);
const connection = z.object({connectionId: identifier});
const session = connection.extend({sessionId});
const databaseScopes = (permissions: readonly string[]) =>
	MCP_DATABASE_PERMISSIONS.map(({value}) => value).filter((value) => permissions.includes(value));

export function registerDatabaseTools(
	tool: RegisterMcpTool, scopes: readonly string[], keyId: string, workbench: MysqlWorkbench
) {
	const granted = databaseScopes(scopes);
	const discovery = granted[0];
	if (!discovery) return;
	const signature = granted.join(",");
	const permissions = new Set(granted);
	const sessionKey = (id: string) => keyId + ":" + signature + ":" + id;
	const verify = (signal?: AbortSignal) => {
		signal?.throwIfAborted();
		const current = getEnabledMcpPermissions(keyId);
		if (!current || databaseScopes(current).join(",") !== signature) {
			databaseError(403, "MCP 密钥的数据库权限已变更，请重新开启会话");
		}
		requireVaultUnlocked();
	};

	tool(discovery, "mysql_list_connections", "列出数据库管理中保存的 MySQL 连接 ID、名称和只读设置。",
		z.object({}), () => {
			verify();
			return {connections: listMysqlConns().map(({id, name, settings}) => ({id, name, readOnly: Boolean(settings?.readOnly)})),
				permissions: granted};
		});
	tool(discovery, "mysql_execute_sql", "执行 MySQL SQL，整批预检读取、插入、更新、删除行和删除对象权限。" +
		"可传上次返回的 sessionId 保留临时表和事务，使用 mysql_query_results 查看分页结果。",
		connection.extend({
			sessionId: sessionId.optional(),
			database: z.string().min(1).max(64).refine((value) => !value.includes("\0")).optional(),
			sql: z.string().trim().min(1).max(100_000)
		}), async (input, signal) => {
			verify(signal);
			const statements = parseMcpMysqlBatch(input.sql, permissions);
			const id = input.sessionId ?? randomBytes(16).toString("hex");
			const key = sessionKey(id);
			const verifyRequest = () => verify(signal);
			const result = await workbench.query(input.connectionId, key, input.sql, input.database, {
				existingSession: input.sessionId !== undefined,
				verify: verifyRequest,
				prepare: (conn) => authorizeMcpMysqlBatch(conn, input.connectionId, keyId, permissions, statements, verifyRequest)
			}).catch((error) => {
				// A caller can close a new session only after receiving its id.
				if (!input.sessionId) workbench.release(input.connectionId, key);
				throw error;
			});
			const output = {sessionId: id, ...result};
			if (JSON.stringify(output).length <= 80_000) return output;
			return {...output, truncated: true, resultCount: result.results.length,
				results: result.results.slice(0, 100).map(({rows, columns, ...info}) =>
					({...info, ...(columns ? {columnCount: columns.length} : {})}))};
		}, "external");
	tool(discovery, "mysql_query_results", "读取同一会话的 SQL 结果页。index 从 0 开始，page 从 1 开始。响应过大时减小 size。",
		session.extend({
			batchId: sessionId,
			index: z.number().int().min(0).max(1599),
			page: z.number().int().min(1).max(1_000_000).default(1),
			size: z.number().int().min(1).max(25).default(10)
		}), ({connectionId, sessionId: id, batchId, index, page, size}) => {
			verify();
			return workbench.page(connectionId, sessionKey(id), batchId, index, page, size, true);
		});
	tool(discovery, "mysql_close_session", "关闭 MySQL MCP 会话，释放查询结果、临时表和未提交的事务。",
		session, ({connectionId, sessionId: id}) => {
			verify();
			workbench.release(connectionId, sessionKey(id));
			return {closed: true};
		}, "destructive");
}
