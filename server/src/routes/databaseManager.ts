import {createPublicKey} from "node:crypto";
import type {FastifyInstance} from "fastify";
import {z} from "zod";
import {databaseConsoleNameLimit, databaseQueryPageSize, type DatabaseStatementProgress} from "../../../shared/databaseManager.js";
import {Result} from "../entity/Result.js";
import {databaseClipboardClientKey, matchDatabaseClipboard, storeDatabaseClipboard} from "../utils/databaseClipboardStore.js";
import {DatabaseManager, testDatabaseLogin} from "../utils/databaseManager.js";
import {validateMysqlQueryEditor} from "../utils/mysqlQueryDiagnostics.js";
import {
	closeDatabaseConsoles, createDatabaseConsole, deleteClosedDatabaseConsole, listClosedDatabaseConsoles,
	listOpenDatabaseConsoles, renameDatabaseConsole, reopenDatabaseConsole, saveDatabaseConsole
} from "../utils/databaseConsoleStore.js";
import {closeDatabaseWorkspaceTabs, listDatabaseWorkspaceTabs, openDatabaseTableTab} from "../utils/databaseWorkspaceStore.js";
import {
	createMysqlConn, deleteMysqlConn, getDatabaseCredentials, listMysqlConns, onMysqlConnChange, updateMysqlConn
} from "../utils/mysqlConnStore.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "../utils/vaultService.js";

const identifier = z.string().min(1).max(64).refine((name) => !name.includes("\0"), "名称不能包含空字符");
const id = z.string().min(1).max(128);
const connectionParams = z.object({id});
const consoleParams = z.object({id: z.coerce.number().int().positive()});
const consoleGeneration = z.number().int().positive();
const session = z.string().regex(/^[a-f0-9]{32}$/);
const missingReplay = "缺少原查询信息，请重新加载整个页面，再选中原查询并点击执行";
const resultReplay = z.object({session, index: z.number().int().min(0).max(2000),
	page: z.number().int().min(1).max(1_000_000), sql: z.string({error: missingReplay}).min(1).max(300_000),
	replayToken: z.string({error: missingReplay}).length(48)});
const consoleDraft = z.object({sql: z.string().max(300_000), database: identifier.nullable()});
const targetQuery = z.object({database: identifier, table: identifier, session: session.optional()});
const ddlQuery = targetQuery.extend({refresh: z.literal("1").optional(), sourceSession: session.optional()});
const sqlReference = z.object({sql: z.string().min(1).max(300_000), position: z.number().int().min(0),
	database: identifier.optional(), session: session.optional()});
const ssh = z.object({
	host: z.string().trim().min(1).max(255), port: z.number().int().min(1).max(65535),
	user: z.string().trim().min(1).max(128), fingerprint: z.string().trim().regex(/^SHA256:[a-zA-Z0-9+/]{43}$/),
	auth: z.enum(["password", "key"])
});
const transport = z.object({
	ssh: ssh.optional(),
	tls: z.boolean().optional(),
	ca: z.string().trim().max(24_000).refine((text) => !text || (text.startsWith("-----BEGIN CERTIFICATE-----") &&
		!text.includes("PRIVATE KEY")), "请输入 CA 证书 PEM").optional(),
	serverPublicKey: z.string().trim().max(8_000).refine((text) => {
		if (!text) return true;
		if (!/^-----BEGIN (RSA )?PUBLIC KEY-----/.test(text)) return false;
		try {
			return !text.includes("PRIVATE KEY") && createPublicKey(text).asymmetricKeyType === "rsa";
		} catch {
			return false;
		}
	}, "请输入 RSA 公钥 PEM").optional()
});
const login = z.object({
	host: z.string().trim().min(1).max(255), port: z.number().int().min(1).max(65535),
	user: z.string().trim().min(1).max(128), password: z.string().max(1024).optional(), transport: transport.optional(),
	sshSecret: z.string().max(48_000).optional(), settings: z.object({
		readOnly: z.boolean().optional(), transaction: z.enum(["auto", "manual"]).optional(),
		switchSchema: z.enum(["auto", "manual", "disabled"]).optional(),
		databases: z.array(identifier).max(10_000).nullable().optional()
	}).optional()
});
const profile = login.extend({name: z.string().trim().min(1).max(255)});
const page = targetQuery.extend({
	page: z.coerce.number().int().min(1).max(10_000).default(1),
	size: z.coerce.number().int().min(1).max(databaseQueryPageSize).default(databaseQueryPageSize),
	filterColumn: identifier.optional(), filter: z.string().max(1000).optional()
});
const fields = z.array(z.object({column: identifier, value: z.string().max(262_144).nullable()})).max(1017);
const rowKey = z.array(z.string().max(4096)).min(1).max(16);
const column = z.object({name: identifier, dataType: z.string().min(1).max(100), nullable: z.boolean(),
	comment: z.string().max(1024), defaultValue: z.string().max(4096).nullable().optional(), autoIncrement: z.boolean().optional()});
const ddlChange = z.discriminatedUnion("kind", [
	z.object({kind: z.literal("database"), collation: identifier}),
	z.object({kind: z.literal("comment"), comment: z.string().max(2048)}),
	column.extend({kind: z.literal("addColumn")}),
	column.extend({kind: z.literal("changeColumn"), from: identifier}),
	z.object({kind: z.literal("dropColumn"), name: identifier}),
	z.object({kind: z.literal("addIndex"), name: identifier, columns: z.array(identifier).min(1).max(16), unique: z.boolean()}),
	z.object({kind: z.literal("dropIndex"), name: identifier})
]);

function handle(error: unknown) {
	if (error instanceof z.ZodError) return Result.error(400, error.issues[0]?.message ?? "参数无效");
	const e = error as Error & {statusCode?: number; vaultLocked?: boolean; code?: string; sqlMessage?: string};
	if (e.vaultLocked) return Result.vaultLockedError(e.message);
	if (e.statusCode) return Result.error(e.statusCode, e.message);
	if (e.code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED") return Result.error(400, "此 MySQL 账户需要 TLS 或已验证的服务器 RSA 公钥");
	if (e.code === "ER_TABLEACCESS_DENIED_ERROR" || e.code === "ER_COLUMNACCESS_DENIED_ERROR") return Result.error(403, "当前 MySQL 账户无权执行此操作");
	if (e.code === "ER_ACCESS_DENIED_ERROR") return Result.error(403, "MySQL 拒绝登录，请检查账号、密码与主机授权");
	return Result.error(502, e.sqlMessage || e.message || e.code || "MySQL 操作失败");
}

export async function databaseManagerRoutes(app: FastifyInstance) {
	const manager = new DatabaseManager();
	const queryRuns = new Map<string, {current?: DatabaseStatementProgress; reportedAt: number; lastElapsedMs?: number}>();
	const stopWatchingConnections = onMysqlConnChange((id) => manager.forget(id));
	app.addHook("onClose", async () => {
		stopWatchingConnections();
		await manager.close();
	});
	app.addHook("onRequest", async (request, reply) => {
		reply.header("Cache-Control", "no-store");
		const site = request.headers["sec-fetch-site"];
		if ((site && site !== "same-origin" && site !== "none") ||
			(!["GET", "HEAD"].includes(request.method) && request.headers["x-node-tools-database"] !== "1")) {
			return reply.send(Result.error(403, "请求来源未授权"));
		}
		try {
			requireVaultUnlocked();
		} catch (error) {
			return reply.send(handle(error));
		}
	});
	app.setErrorHandler((error, _request, reply) => reply.send(handle(error)));

	app.put("/clipboard", async (request) => {
		const {cells} = z.object({cells: z.array(z.string()).min(1)}).parse(request.body);
		storeDatabaseClipboard(databaseClipboardClientKey(request.ip), cells, resolveActiveKeyMaterial());
		return Result.ok();
	});
	app.post("/clipboard/resolve", async (request) => {
		const {text} = z.object({text: z.string()}).parse(request.body);
		return Result.ok(matchDatabaseClipboard(databaseClipboardClientKey(request.ip), text, resolveActiveKeyMaterial()));
	});

	app.get("/workspace-tabs", async () => Result.ok(listDatabaseWorkspaceTabs()));
	app.post("/workspace-tabs/tables", async (request) => Result.ok(openDatabaseTableTab(
		targetQuery.pick({database: true, table: true}).extend({connectionId: id}).parse(request.body)
	)));
	app.post("/workspace-tabs/close", async (request) => {
		const {consoles, tableTabs} = z.object({
			consoles: z.array(z.object({id: z.number().int().positive(), generation: consoleGeneration})),
			tableTabs: z.array(z.number().int().positive()),
		}).parse(request.body);
		closeDatabaseWorkspaceTabs(consoles, tableTabs);
		return Result.ok();
	});

	app.get("/query-consoles", async () => Result.ok(listOpenDatabaseConsoles()));
	app.get("/query-consoles/history", async () => Result.ok(listClosedDatabaseConsoles()));
	app.post("/query-consoles", async (request) => {
		const {connectionId, ...draft} = consoleDraft.extend({connectionId: id}).parse(request.body);
		return Result.ok(createDatabaseConsole(connectionId, draft));
	});
	app.patch("/query-consoles/:id", async (request) => {
		const {id} = consoleParams.parse(request.params);
		const {generation, ...draft} = consoleDraft.extend({generation: consoleGeneration}).parse(request.body);
		saveDatabaseConsole(id, generation, draft);
		return Result.ok();
	});
	app.patch("/query-consoles/:id/name", async (request) => {
		const {id} = consoleParams.parse(request.params);
		const {generation, name} = z.object({generation: consoleGeneration,
			name: z.string().trim().min(1).max(databaseConsoleNameLimit)}).parse(request.body);
		renameDatabaseConsole(id, generation, name);
		return Result.ok();
	});
	app.post("/query-consoles/close", async (request) => {
		const {consoles} = z.object({consoles: z.array(z.object({id: z.number().int().positive(), generation: consoleGeneration})).min(1)}).parse(request.body);
		closeDatabaseConsoles(consoles);
		return Result.ok();
	});
	app.post("/query-consoles/:id/reopen", async (request) =>
		Result.ok(reopenDatabaseConsole(consoleParams.parse(request.params).id)));
	app.delete("/query-consoles/:id", async (request) => {
		deleteClosedDatabaseConsole(consoleParams.parse(request.params).id);
		return Result.ok();
	});

	app.get("/connections", async () => Result.ok(listMysqlConns()));
	app.post("/connections/test", async (request) => {
		const input = login.extend({id: id.optional()}).parse(request.body);
		const saved = input.id ? getDatabaseCredentials(input.id) : undefined;
		const sshSecret = input.sshSecret ?? (input.transport?.ssh?.auth === saved?.transport?.ssh?.auth ? saved?.sshSecret : undefined);
		return Result.ok(await testDatabaseLogin({...input, password: input.password ?? saved?.password ?? "", sshSecret}));
	});
	app.post("/connections", async (request) => {
		const input = profile.parse(request.body);
		return Result.ok(createMysqlConn({...input, password: input.password ?? ""}));
	});
	app.patch("/connections/:id", async (request) => {
		const {id} = connectionParams.parse(request.params);
		return Result.ok(updateMysqlConn(id, profile.parse(request.body)));
	});
	app.delete("/connections/:id", async (request) => {
		const {id} = connectionParams.parse(request.params);
		deleteMysqlConn(id);
		return Result.ok();
	});
	app.get("/connections/:id/databases", async (request) =>
		Result.ok(await manager.databases(connectionParams.parse(request.params).id)));
	app.get("/connections/:id/tables", async (request) => {
		const {database} = targetQuery.pick({database: true}).parse(request.query);
		return Result.ok(await manager.tables(connectionParams.parse(request.params).id, database));
	});
	app.get("/connections/:id/search", async (request) => {
		const {q} = z.object({q: z.string().trim().min(1).max(128)}).parse(request.query);
		return Result.ok(await manager.search(connectionParams.parse(request.params).id, q));
	});
	app.get("/connections/:id/schema", async (request) => Result.ok(await manager.schema({
		connectionId: connectionParams.parse(request.params).id, ...targetQuery.parse(request.query)
	})));
	app.get("/connections/:id/completion", async (request) => {
		const {database} = z.object({database: identifier.optional()}).parse(request.query);
		return Result.ok(await manager.completion(connectionParams.parse(request.params).id, database));
	});
	app.get("/connections/:id/ddl", async (request) => {
		const {database, table, refresh} = ddlQuery.parse(request.query);
		return Result.ok(await manager.ddl({connectionId: connectionParams.parse(request.params).id, database, table}, refresh === "1"));
	});
	app.get("/connections/:id/ddl/definition", async (request) => {
		const {session, refresh, sourceSession, ...target} = ddlQuery.parse(request.query);
		return Result.ok(await manager.ddlDefinition({connectionId: connectionParams.parse(request.params).id, ...target}, session, refresh === "1", sourceSession));
	});
	app.get("/connections/:id/ddl/column", async (request) => {
		const {session, sourceSession, column, database, table, temporary} = ddlQuery.extend({
			column: identifier, temporary: z.literal("true").optional()
		}).parse(request.query);
		const target = {connectionId: connectionParams.parse(request.params).id, database, table};
		return Result.ok(await manager.columnDdl(target, column, session, sourceSession, temporary === "true"));
	});
	app.post("/connections/:id/ddl/reference", async (request) => {
		const input = sqlReference.parse(request.body);
		return Result.ok(await manager.ddlReference(connectionParams.parse(request.params).id, input));
	});
	app.post("/connections/:id/query/hover", async (request) => {
		const input = sqlReference.parse(request.body);
		return Result.ok(await manager.sqlHover(connectionParams.parse(request.params).id, input));
	});
	app.get("/connections/:id/collations", async (request) => {
		const {database} = z.object({database: identifier}).parse(request.query);
		return Result.ok(await manager.collations(connectionParams.parse(request.params).id, database));
	});
	app.post("/connections/:id/ddl", async (request) => {
		const {database, table, change, apply} = z.object({database: identifier, table: identifier.optional(),
			change: ddlChange, apply: z.boolean()}).parse(request.body);
		return Result.ok(await manager.changeDdl(connectionParams.parse(request.params).id, database, table, change, apply));
	});
	app.post("/connections/:id/query", async (request) => {
		const {id} = connectionParams.parse(request.params);
		const input = z.object({session, runId: session.optional(), sql: z.string().min(1).max(300_000).refine((sql) => sql.trim()),
			database: identifier.optional()}).parse(request.body);
		if (!input.runId) return Result.ok(await manager.workbench.query(id, input.session, input.sql.trim(), input.database));
		const key = JSON.stringify([id, input.session, input.runId]);
		if (queryRuns.has(key)) return Result.error(409, "该次查询正在执行");
		const progress: {current?: DatabaseStatementProgress; reportedAt: number; lastElapsedMs?: number} = {reportedAt: 0};
		queryRuns.set(key, progress);
		try {
			const result = await manager.workbench.query(id, input.session, input.sql, input.database, undefined, (statement) => {
				if (statement.status !== "running" && statement.elapsedMs !== undefined) progress.lastElapsedMs = statement.elapsedMs;
				progress.current = {...statement, elapsedMs: statement.elapsedMs ?? progress.lastElapsedMs};
				progress.reportedAt = performance.now();
			});
			return Result.ok({...result, statementProgress: progress.current});
		} catch (error) {
			const failure = handle(error);
			return progress.current ? failure.setResult({statementProgress: progress.current}) : failure;
		} finally {
			queryRuns.delete(key);
		}
	});
	app.get("/connections/:id/query/progress/:runId", async (request) => {
		const {id, runId} = connectionParams.extend({runId: session}).parse(request.params);
		const input = z.object({session}).parse(request.query);
		const progress = queryRuns.get(JSON.stringify([id, input.session, runId]));
		if (!progress?.current) return Result.ok(null);
		const {current} = progress;
		return Result.ok(current.status === "running" ? {...current, elapsedMs: (current.elapsedMs ?? 0) + performance.now() - progress.reportedAt} : current);
	});
	app.post("/query/diagnostics", async (request) => {
		const {sql} = z.object({sql: z.string().max(300_000)}).parse(request.body);
		return Result.ok(validateMysqlQueryEditor(sql));
	});
	app.get("/connections/:id/query/results/:batchId", async (request) => {
		const {id, batchId} = connectionParams.extend({batchId: session}).parse(request.params);
		const input = z.object({session, index: z.coerce.number().int().min(0).max(2000),
			page: z.coerce.number().int().min(1).max(1_000_000), size: z.coerce.number().int().min(1).max(databaseQueryPageSize)}).parse(request.query);
		return Result.ok(manager.workbench.page(id, input.session, batchId, input.index, input.page, input.size));
	});
	app.post("/connections/:id/query/results/:batchId", async (request) => {
		const {id, batchId} = connectionParams.extend({batchId: session}).parse(request.params);
		const input = resultReplay.parse(request.body);
		return Result.ok(await manager.workbench.automaticPage(id, batchId, input));
	});
	app.post("/connections/:id/query/results/:batchId/refresh", async (request) => {
		const {id, batchId} = connectionParams.extend({batchId: session}).parse(request.params);
		const input = resultReplay.parse(request.body);
		return Result.ok(await manager.workbench.refreshResult(id, batchId, input));
	});
	app.post("/connections/:id/session", async (request) => {
		const input = z.object({session, action: z.enum(["commit", "rollback", "close"])}).parse(request.body);
		const {id} = connectionParams.parse(request.params);
		if (input.action === "close") manager.workbench.release(id, input.session);
		else await manager.workbench.finish(id, input.session, input.action);
		return Result.ok();
	});
	app.get("/connections/:id/rows", async (request) => {
		const {database, table, session: activeSession, previewSession, ...query} = page.extend({
			previewSession: session.optional(),
		}).parse(request.query);
		return Result.ok(await manager.rows({connectionId: connectionParams.parse(request.params).id, database, table},
			query, activeSession, previewSession));
	});
	app.get("/connections/:id/cell-text/:textId", async (request) => {
		const {id, textId} = connectionParams.extend({textId: session}).parse(request.params);
		const input = z.object({session: session.optional()}).parse(request.query);
		return Result.ok(manager.cellText(id, textId, input.session));
	});
	app.post("/connections/:id/query/delete-row", async (request) => {
		const {id} = connectionParams.parse(request.params);
		const input = z.object({session, editId: session}).strict().parse(request.body);
		return Result.ok(await manager.deleteQueryRow(id, input.session, input.editId));
	});
	app.post("/connections/:id/cell-edit", {bodyLimit: 25 * 1024 * 1024}, async (request) => {
		const {id} = connectionParams.parse(request.params);
		const {apply, ...input} = z.object({
			session, editId: session, column: z.number().int().min(0).max(1016), value: z.string().max(4_194_304), apply: z.boolean(),
		}).parse(request.body);
		return Result.ok(await manager.editCell(id, input, apply));
	});
	app.post("/connections/:id/cell-edits", {bodyLimit: 25 * 1024 * 1024}, async (request) => {
		const {id} = connectionParams.parse(request.params);
		const {apply, ...input} = z.object({
			session, apply: z.boolean(),
			rows: z.array(z.object({
				editId: session, changes: z.array(z.object({
					column: z.number().int().min(0).max(1016), value: z.string().max(4_194_304).nullable(),
				})).min(1).max(1017),
			})).min(1).max(databaseQueryPageSize),
		}).parse(request.body);
		return Result.ok(await manager.editCells(id, input, apply));
	});

	app.post("/connections/:id/rows", async (request) => {
		const target = {connectionId: connectionParams.parse(request.params).id, ...targetQuery.parse(request.query)};
		const payload = z.object({values: fields}).parse(request.body);
		await manager.mutate(target, "insert", payload.values, undefined, target.session);
		return Result.ok();
	});
	app.patch("/connections/:id/rows", async (request) => {
		const target = {connectionId: connectionParams.parse(request.params).id, ...targetQuery.parse(request.query)};
		const payload = z.object({values: fields, key: rowKey}).parse(request.body);
		await manager.mutate(target, "update", payload.values, payload.key, target.session);
		return Result.ok();
	});
	app.post("/connections/:id/rows/delete", async (request) => {
		const target = {connectionId: connectionParams.parse(request.params).id, ...targetQuery.parse(request.query)};
		const payload = z.object({key: rowKey}).parse(request.body);
		await manager.mutate(target, "delete", [], payload.key, target.session);
		return Result.ok();
	});
}
