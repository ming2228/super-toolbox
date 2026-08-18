import fs from "fs";
import {FastifyInstance} from "fastify";
import Database from "better-sqlite3";
import mysql from "mysql2/promise";
import {Client as PgClient} from "pg";
import {Result} from "../entity/Result.js";
import * as projectStore from "../utils/sqlProjectStore.js";
import * as treeStore from "../utils/sqlTreeStore.js";
import {introspectMysql, introspectPgsql, introspectSqlite, type SqlRowsQuery} from "../utils/sqlIntrospect.js";
import {ddlToSchema} from "../utils/sqlSchemaDdl.js";
import {validateSql} from "../utils/sqlValidate.js";
import type {SqlDialect, SqlSchema} from "../utils/sqlTypes.js";

function wrap(err: unknown) {
	const e = err as {statusCode?: number; message?: string};
	return Result.error(e.statusCode || 500, e.message || "failed");
}

function badRequest(message: string): Error & {statusCode: number} {
	return Object.assign(new Error(message), {statusCode: 400});
}

type ConnectionSecrets = {
	username: string;
	password: string;
	host: string | null;
	port: number | null;
	dbName: string | null;
	sqlitePath: string | null;
	dialect: SqlDialect;
};

/**
 * Introspects a live connection's structure into a SqlSchema. Only runs the
 * fixed, module-internal introspection queries (via SqlRowsQuery) — never
 * forwards user-authored SQL to sqlite/mysql/pgsql connections here.
 */
async function loadSchemaFromConnection(secrets: ConnectionSecrets): Promise<SqlSchema> {
	if (secrets.dialect === "sqlite") {
		const sqlitePath = secrets.sqlitePath;
		if (!sqlitePath) throw badRequest("sqlite 数据库需要提供文件路径");
		if (!fs.existsSync(sqlitePath)) throw badRequest("sqlite 文件不存在");
		let db: Database.Database;
		try {
			db = new Database(sqlitePath, {readonly: true, fileMustExist: true});
		} catch (e) {
			throw badRequest(`无法打开 sqlite 文件：${(e as Error).message}`);
		}
		try {
			return introspectSqlite(db);
		} finally {
			db.close();
		}
	}

	try {
		if (secrets.dialect === "mysql") {
			const conn = await mysql.createConnection({
				host: secrets.host ?? undefined,
				port: secrets.port ?? 3306,
				user: secrets.username,
				password: secrets.password,
				database: secrets.dbName ?? undefined,
				multipleStatements: false
			});
			try {
				const query: SqlRowsQuery = async (sql, params) => {
					const [rows] = await conn.query(sql, params);
					return rows as Record<string, unknown>[];
				};
				return await introspectMysql(query, secrets.dbName ?? "");
			} finally {
				await conn.end();
			}
		}

		const client = new PgClient({
			host: secrets.host ?? undefined,
			port: secrets.port ?? 5432,
			user: secrets.username,
			password: secrets.password,
			database: secrets.dbName ?? undefined,
			connectionTimeoutMillis: 10000
		});
		await client.connect();
		try {
			const query: SqlRowsQuery = async (sql, params) => {
				const res = await client.query(sql, params);
				return res.rows as Record<string, unknown>[];
			};
			return await introspectPgsql(query, secrets.dbName ?? "");
		} finally {
			await client.end();
		}
	} catch (e) {
		const err = e as {statusCode?: number; message?: string};
		if (err.statusCode) throw e;
		throw badRequest(`连接数据库失败：${err.message ?? "未知错误"}`);
	}
}

type ProjectBody = {
	name?: string;
	dialect?: SqlDialect;
	source?: "custom" | "connection";
	host?: string;
	port?: number;
	dbName?: string;
	sqlitePath?: string;
	username?: string;
	password?: string;
};

export async function quickSqlRoutes(fastify: FastifyInstance) {
	fastify.get("/projects", async () => {
		try {
			return Result.ok(projectStore.listProjects());
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/projects", async (request) => {
		try {
			const body = request.body as ProjectBody;
			if (typeof body.name !== "string" || !body.dialect || !body.source) {
				return Result.error(400, "参数不完整");
			}
			if (body.source === "custom") {
				return Result.ok(projectStore.createCustomProject({name: body.name, dialect: body.dialect}));
			}
			if (body.source === "connection") {
				const schema = await loadSchemaFromConnection({
					dialect: body.dialect,
					host: body.host ?? null,
					port: body.port ?? null,
					dbName: body.dbName ?? null,
					sqlitePath: body.sqlitePath ?? null,
					username: body.username ?? "",
					password: body.password ?? ""
				});
				const created = projectStore.createConnectionProject(
					{
						name: body.name,
						dialect: body.dialect,
						host: body.host,
						port: body.port,
						dbName: body.dbName,
						sqlitePath: body.sqlitePath,
						username: body.username,
						password: body.password
					},
					schema
				);
				return Result.ok(created);
			}
			return Result.error(400, "不支持的 source");
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/projects/:id", async (request) => {
		try {
			return Result.ok(projectStore.getProject(request.params.id));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/projects/:id", async (request) => {
		try {
			const body = request.body as ProjectBody;
			const existing = projectStore.getProject(request.params.id);
			if (body.dialect !== undefined && body.dialect !== existing.dialect) {
				return Result.error(400, "不支持修改数据库类型");
			}
			if (existing.source === "connection") {
				const updated = projectStore.updateConnection(request.params.id, {
					name: body.name ?? existing.name,
					dialect: existing.dialect,
					host: body.host ?? existing.host ?? undefined,
					port: body.port ?? existing.port ?? undefined,
					dbName: body.dbName ?? existing.dbName ?? undefined,
					sqlitePath: body.sqlitePath ?? existing.sqlitePath ?? undefined,
					username: body.username,
					password: body.password
				});
				return Result.ok(updated);
			}
			if (typeof body.name !== "string") {
				return Result.error(400, "name 不能为空");
			}
			return Result.ok(projectStore.renameProject(request.params.id, body.name));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/projects/:id", async (request) => {
		try {
			projectStore.deleteProject(request.params.id);
			return Result.ok({ok: true});
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/projects/:id/refresh-schema", async (request) => {
		try {
			const project = projectStore.getProject(request.params.id);
			if (project.source !== "connection") {
				return Result.error(403, "仅连库项目可刷新结构");
			}
			const secrets = projectStore.getConnectionSecrets(request.params.id);
			const schema = await loadSchemaFromConnection(secrets);
			return Result.ok(projectStore.replaceConnectionSchema(request.params.id, schema));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/projects/:id/schema", async (request) => {
		try {
			const body = request.body as {schema?: SqlSchema};
			if (!body.schema || !Array.isArray(body.schema.tables)) {
				return Result.error(400, "schema 格式不正确");
			}
			return Result.ok(projectStore.putCustomSchema(request.params.id, body.schema));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/projects/:id/parse-ddl", async (request) => {
		try {
			const body = request.body as {ddl?: string};
			if (typeof body.ddl !== "string" || !body.ddl.trim()) {
				return Result.error(400, "ddl 不能为空");
			}
			const project = projectStore.getProject(request.params.id);
			const schema = ddlToSchema(body.ddl, project.dialect);
			return Result.ok(projectStore.putCustomSchema(request.params.id, schema));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/projects/:id/tree", async (request) => {
		try {
			return Result.ok(treeStore.listTree(request.params.id));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/projects/:id/folders", async (request) => {
		try {
			const body = request.body as {parentId?: string | null; name?: string};
			if (typeof body.name !== "string") return Result.error(400, "name 不能为空");
			const folder = treeStore.createFolder({
				projectId: request.params.id,
				parentId: body.parentId ?? null,
				name: body.name
			});
			return Result.ok(folder);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/folders/:id", async (request) => {
		try {
			const body = request.body as {name?: string; parentId?: string | null; sortOrder?: number};
			return Result.ok(treeStore.updateFolder(request.params.id, body));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/folders/:id", async (request) => {
		try {
			treeStore.deleteFolder(request.params.id);
			return Result.ok({ok: true});
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/projects/:id/snippets", async (request) => {
		try {
			const body = request.body as {folderId?: string | null; name?: string; content?: string};
			if (typeof body.name !== "string") return Result.error(400, "name 不能为空");
			const snippet = treeStore.createSnippet({
				projectId: request.params.id,
				folderId: body.folderId ?? null,
				name: body.name,
				content: body.content
			});
			return Result.ok(snippet);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/snippets/:id", async (request) => {
		try {
			return Result.ok(treeStore.getSnippet(request.params.id));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/snippets/:id", async (request) => {
		try {
			const body = request.body as {
				name?: string;
				folderId?: string | null;
				content?: string;
				sortOrder?: number;
			};
			return Result.ok(treeStore.updateSnippet(request.params.id, body));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/snippets/:id", async (request) => {
		try {
			treeStore.deleteSnippet(request.params.id);
			return Result.ok({ok: true});
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/projects/:id/validate", async (request) => {
		try {
			const body = request.body as {sql?: string};
			if (typeof body.sql !== "string") return Result.error(400, "sql 不能为空");
			const project = projectStore.getProject(request.params.id);
			return Result.ok(validateSql(body.sql, project.dialect, project.schema));
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get("/active", async () => {
		try {
			return Result.ok(projectStore.getQuickSqlActive());
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.put("/active", async (request) => {
		try {
			const body = request.body as {projectId?: string | null; snippetId?: string | null} | null | undefined;
			if (body == null) return Result.error(400, "参数不完整");
			projectStore.setQuickSqlActive({
				projectId: body.projectId ?? null,
				snippetId: body.snippetId ?? null
			});
			return Result.ok(projectStore.getQuickSqlActive());
		} catch (e) {
			return wrap(e);
		}
	});
}
