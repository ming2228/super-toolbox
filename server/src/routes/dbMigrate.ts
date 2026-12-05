import type {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import type {
	DbMapping,
	MigrationSelection,
	MysqlConnectionConfig,
	MysqlServerConfig
} from "../types/dbMigrate.js";
import * as jobStore from "../utils/migrateJobStore.js";
import {validateDataQuery} from "../utils/mysqlDataQuery.js";
import * as migrate from "../utils/mysqlMigrateService.js";
import {getMysqlConn, getMysqlConnSecrets} from "../utils/mysqlConnStore.js";

function isConn(v: unknown): v is MysqlConnectionConfig {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	if (typeof o.connId === "string" && typeof o.database === "string") {
		return true;
	}
	return typeof o.host === "string" && typeof o.user === "string" && typeof o.database === "string"
		&& typeof o.password === "string";
}

function isServer(v: unknown): v is MysqlServerConfig {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	if (typeof o.connId === "string") {
		return true;
	}
	return typeof o.host === "string" && typeof o.user === "string" && typeof o.password === "string";
}

function isSelection(v: unknown): v is MigrationSelection {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return (
		Array.isArray(o.tables) &&
		Array.isArray(o.views) &&
		Array.isArray(o.procedures) &&
		Array.isArray(o.functions) &&
		Array.isArray(o.triggers) &&
		Array.isArray(o.events)
	);
}

function isMapping(v: unknown): v is DbMapping {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return (
		typeof o.sourceDatabase === "string" &&
		typeof o.targetDatabase === "string" &&
		isSelection(o.selection)
	);
}

async function resolveServerConfig(cfg: MysqlServerConfig): Promise<MysqlServerConfig> {
	if (cfg.connId) {
		const secrets = getMysqlConnSecrets(cfg.connId);
		if (secrets.transport?.ssh) throw Object.assign(new Error("SSH 隧道连接请在数据库管理中使用"), {statusCode: 400});
		return secrets;
	}
	return cfg;
}

async function resolveConnectionConfig(cfg: MysqlConnectionConfig): Promise<MysqlConnectionConfig> {
	if (cfg.connId) {
		const secrets = await resolveServerConfig(cfg);
		return {...secrets, database: cfg.database};
	}
	return cfg;
}

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number; vaultLocked?: boolean};
	if (e.statusCode === 403 && e.vaultLocked) return Result.vaultLockedError(e.message);
	if (e.statusCode === 403) return Result.error(403, e.message);
	if (e.statusCode === 404) return Result.error(404, e.message);
	if (e.statusCode === 400) return Result.error(400, e.message);
	return Result.errorMsg(e instanceof Error ? e.message : "操作失败");
}

export async function dbMigrateRoutes(fastify: FastifyInstance) {
	fastify.post("/test-connection", async (request) => {
		try {
			const body = request.body as {connection?: MysqlServerConfig | MysqlConnectionConfig};
			if (!isServer(body.connection)) return Result.error(400, "连接信息不完整");
			const resolved = await resolveServerConfig(body.connection);
			return Result.ok(await migrate.testConnection(resolved));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/databases", async (request) => {
		try {
			const body = request.body as {connection?: MysqlServerConfig};
			if (!isServer(body.connection)) return Result.error(400, "连接信息不完整");
			const resolved = await resolveServerConfig(body.connection);
			return Result.ok(await migrate.listDatabases(resolved));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/objects", async (request) => {
		try {
			const body = request.body as {connection?: MysqlConnectionConfig};
			if (!isConn(body.connection)) return Result.error(400, "连接信息不完整");
			const resolved = await resolveConnectionConfig(body.connection);
			return Result.ok(await migrate.listObjects(resolved));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/validateDataQuery", async (request) => {
		try {
			const body = request.body as {
				connection?: MysqlConnectionConfig;
				table?: string;
				sql?: string;
			};
			if (!isConn(body.connection) || typeof body.table !== "string" || typeof body.sql !== "string") {
				return Result.error(400, "参数不完整");
			}
			const resolved = await resolveConnectionConfig(body.connection);
			return Result.ok(await validateDataQuery(resolved, body.table, body.sql));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/jobs", async (request) => {
		const job = jobStore.tryBeginJob();
		if (!job) {
			return Result.error(429, "已有迁移任务正在运行");
		}
		try {
			const body = request.body as {
				source?: MysqlServerConfig;
				target?: MysqlServerConfig;
				mappings?: unknown;
			};
			if (
				!isServer(body.source) ||
				!isServer(body.target) ||
				!Array.isArray(body.mappings) ||
				body.mappings.length === 0 ||
				!body.mappings.every(isMapping)
			) {
				jobStore.markFailed(job.id, "参数不完整");
				return Result.error(400, "参数不完整");
			}

			if (body.target.connId && getMysqlConn(body.target.connId)?.settings?.readOnly) {
				jobStore.markFailed(job.id, "只读连接不能用作迁移目标");
				return Result.error(403, "只读连接不能用作迁移目标");
			}
			const resolvedSource = await resolveServerConfig(body.source);
			const resolvedTarget = await resolveServerConfig(body.target);

			for (const m of body.mappings) {
				if (
					!migrate.isValidMysqlDatabaseName(m.sourceDatabase) ||
					!migrate.isValidMysqlDatabaseName(m.targetDatabase)
				) {
					jobStore.markFailed(job.id, "数据库名称不合法");
					return Result.error(400, "数据库名称不合法");
				}
				if (migrate.mappingHasForbiddenSelfDataCopy(resolvedSource, resolvedTarget, m)) {
					jobStore.markFailed(job.id, "源与目标不能是同一数据库（迁数据会死循环）");
					return Result.error(
						400,
						"源与目标是同一数据库：不能迁移表数据（无唯一键时 INSERT 会无限增长）。请改用另一个库作目标，或只勾选结构迁移。"
					);
				}
				for (const t of m.selection.tables) {
					if (!t.migrateData) continue;
					const q = t.dataQuery?.trim();
					if (!q) continue;
					try {
						await validateDataQuery(
							migrate.withDatabase(resolvedSource, m.sourceDatabase),
							t.name,
							q
						);
					} catch (e) {
						const msg = e instanceof Error ? e.message : "自定义查询校验失败";
						jobStore.markFailed(job.id, `${m.sourceDatabase}.${t.name}: ${msg}`);
						return Result.error(400, `${m.sourceDatabase}.${t.name}: ${msg}`);
					}
				}
			}

			const autoSchemaTables: string[] = [];
			const normalizedMappings: DbMapping[] = [];

			for (const m of body.mappings) {
				const targetCfg = migrate.withDatabase(resolvedTarget, m.targetDatabase);
				let exists = false;
				try {
					exists = await migrate.databaseExistsOnServer(resolvedTarget, m.targetDatabase);
				} catch (e) {
					jobStore.markFailed(job.id, e instanceof Error ? e.message : "检查目标库失败");
					return Result.errorMsg(e instanceof Error ? e.message : "检查目标库失败");
				}

				if (!exists) {
					const tables = m.selection.tables
						.map((t) => {
							if (t.migrateData && !t.migrateSchema) {
								autoSchemaTables.push(`${m.targetDatabase}.${t.name}`);
								return {...t, migrateSchema: true};
							}
							if (!t.migrateData && t.dataQuery) {
								const {dataQuery, ...rest} = t;
								return rest;
							}
							return {...t};
						})
						.filter((t) => t.migrateSchema || t.migrateData);
					normalizedMappings.push({
						...m,
						selection: {...m.selection, tables}
					});
				} else {
					const {selection, autoSchemaTables: auto} = await migrate.normalizeSelection(
						m.selection,
						targetCfg
					);
					autoSchemaTables.push(...auto.map((t) => `${m.targetDatabase}.${t}`));
					const tables = selection.tables.map((t) => {
						if (!t.migrateData && t.dataQuery) {
							const {dataQuery, ...rest} = t;
							return rest;
						}
						return t;
					});
					normalizedMappings.push({...m, selection: {...selection, tables}});
				}
			}

			if (autoSchemaTables.length) {
				jobStore.appendLog(
					job.id,
					"info",
					`已自动补上表结构迁移: ${autoSchemaTables.join(", ")}`
				);
			}

			migrate.startMigrationJob(job.id, resolvedSource, resolvedTarget, normalizedMappings);
			return Result.ok({jobId: job.id, autoSchemaTables});
		} catch (e) {
			const msg = e instanceof Error ? e.message : "创建任务失败";
			jobStore.markFailed(job.id, msg);
			return Result.errorMsg(msg);
		}
	});

	fastify.get<{Params: {id: string}; Querystring: {after?: string}}>("/jobs/:id", async (request) => {
		const after = request.query.after != null ? Number(request.query.after) : -1;
		const job = jobStore.getPublicJob(request.params.id, Number.isFinite(after) ? after : -1);
		if (!job) return Result.error(404, "任务不存在");
		return Result.ok(job);
	});

	fastify.post<{Params: {id: string}}>("/jobs/:id/cancel", async (request) => {
		const ok = jobStore.requestCancel(request.params.id);
		if (!ok) return Result.error(404, "任务不存在");
		return Result.ok({ok: true});
	});
}
