import type {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import type {MigrationSelection, MysqlConnectionConfig, MysqlServerConfig} from "../types/dbMigrate.js";
import * as jobStore from "../utils/migrateJobStore.js";
import * as migrate from "../utils/mysqlMigrateService.js";

function isConn(v: unknown): v is MysqlConnectionConfig {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return typeof o.host === "string" && typeof o.user === "string" && typeof o.database === "string"
		&& typeof o.password === "string";
}

function isServer(v: unknown): v is MysqlServerConfig {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return typeof o.host === "string" && typeof o.user === "string" && typeof o.password === "string";
}

export async function dbMigrateRoutes(fastify: FastifyInstance) {
	fastify.post("/test-connection", async (request) => {
		try {
			const body = request.body as {connection?: MysqlServerConfig | MysqlConnectionConfig};
			if (!isServer(body.connection)) return Result.error(400, "连接信息不完整");
			return Result.ok(await migrate.testConnection(body.connection));
		} catch (e) {
			return Result.errorMsg(e instanceof Error ? e.message : "连接失败");
		}
	});

	fastify.post("/databases", async (request) => {
		try {
			const body = request.body as {connection?: MysqlServerConfig};
			if (!isServer(body.connection)) return Result.error(400, "连接信息不完整");
			return Result.ok(await migrate.listDatabases(body.connection));
		} catch (e) {
			return Result.errorMsg(e instanceof Error ? e.message : "列出数据库失败");
		}
	});

	fastify.post("/objects", async (request) => {
		try {
			const body = request.body as {connection?: MysqlConnectionConfig};
			if (!isConn(body.connection)) return Result.error(400, "连接信息不完整");
			return Result.ok(await migrate.listObjects(body.connection));
		} catch (e) {
			return Result.errorMsg(e instanceof Error ? e.message : "列出对象失败");
		}
	});

	fastify.post("/jobs", async (request) => {
		const job = jobStore.tryBeginJob();
		if (!job) {
			return Result.error(429, "已有迁移任务正在运行");
		}
		try {
			const body = request.body as {
				source?: MysqlConnectionConfig;
				target?: MysqlConnectionConfig;
				selection?: MigrationSelection;
			};
			if (!isConn(body.source) || !isConn(body.target) || !body.selection) {
				jobStore.markFailed(job.id, "参数不完整");
				return Result.error(400, "参数不完整");
			}
			const wantsData = (body.selection.tables ?? []).some((t) => t.migrateData);
			if (migrate.isSameMysqlDatabase(body.source, body.target) && wantsData) {
				jobStore.markFailed(job.id, "源与目标不能是同一数据库（迁数据会死循环）");
				return Result.error(
					400,
					"源与目标是同一数据库：不能迁移表数据（无唯一键时 INSERT 会无限增长）。请改用另一个库作目标，或只勾选结构迁移。"
				);
			}
			const {selection, autoSchemaTables} = await migrate.normalizeSelection(body.selection, body.target);
			if (autoSchemaTables.length) {
				jobStore.appendLog(
					job.id,
					"info",
					`已自动补上表结构迁移: ${autoSchemaTables.join(", ")}`
				);
			}
			migrate.startMigrationJob(job.id, body.source, body.target, selection);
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
