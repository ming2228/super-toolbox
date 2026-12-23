import {nextSnowflakeId} from "./snowflake.js";
import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {
	CONFIG_ID_QUICK_SQL_PROJECT,
	CONFIG_ID_QUICK_SQL_SNIPPET,
	QUICK_SQL_ACTIVE_PROJECT_NOTE,
	QUICK_SQL_ACTIVE_SNIPPET_NOTE,
	getConfigContent,
	getVaultDb,
	unixNow,
	upsertConfig
} from "./vaultDb.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";
import {schemaToDdl} from "./sqlSchemaDdl.js";
import {EMPTY_SQL_SCHEMA, type SqlDialect, type SqlProjectDetail, type SqlProjectPublic, type SqlSchema} from "./sqlTypes.js";

const NAME_MAX = 255;
const DIALECTS: SqlDialect[] = ["mysql", "sqlite", "pgsql"];
const DEFAULT_PORTS: Record<SqlDialect, number | null> = {mysql: 3306, pgsql: 5432, sqlite: null};

type ProjectRow = {
	id: string;
	update_at: number;
	name: string;
	dialect: string;
	source: string;
	schema_json: string;
	host: string | null;
	port: number | null;
	db_name: string | null;
	sqlite_path: string | null;
	username_enc: string;
	password_enc: string;
};

export function normalizeName(name: string): string {
	const n = name.trim();
	if (!n) throw Object.assign(new Error("名称不能为空"), {statusCode: 400});
	if (n.length > NAME_MAX) throw Object.assign(new Error("名称过长"), {statusCode: 400});
	return n;
}

export function assertValidDialect(dialect: string): SqlDialect {
	if (!DIALECTS.includes(dialect as SqlDialect)) {
		throw Object.assign(new Error("不支持的数据库类型"), {statusCode: 400});
	}
	return dialect as SqlDialect;
}

function assertUniqueProjectName(name: string, excludeId?: string): void {
	const row = excludeId
		? (getVaultDb()
				.prepare(`SELECT id FROM sql_project WHERE name = ? AND id != ?`)
				.get(name, excludeId) as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM sql_project WHERE name = ?`)
				.get(name) as {id: string} | undefined);
	if (row) throw Object.assign(new Error("项目名称已存在"), {statusCode: 400});
}

function rowToPublic(row: ProjectRow): SqlProjectPublic {
	return {
		id: row.id,
		name: row.name,
		dialect: row.dialect as SqlDialect,
		source: row.source as SqlProjectPublic["source"],
		host: row.host,
		port: row.port,
		dbName: row.db_name,
		sqlitePath: row.sqlite_path,
		updateAt: row.update_at
	};
}

function rowToDetail(row: ProjectRow): SqlProjectDetail {
	const dialect = row.dialect as SqlDialect;
	const schema = JSON.parse(row.schema_json) as SqlSchema;
	return {
		...rowToPublic(row),
		schema,
		ddl: schemaToDdl(schema, dialect)
	};
}

function getRow(id: string): ProjectRow | null {
	return (
		(getVaultDb()
			.prepare(
				`SELECT id, update_at, name, dialect, source, schema_json, host, port, db_name, sqlite_path, username_enc, password_enc FROM sql_project WHERE id = ?`
			)
			.get(id) as ProjectRow | undefined) ?? null
	);
}

function decryptOrEmpty(enc: string, keyMaterial: string): string {
	if (!enc) return "";
	return vaultDecrypt(enc, keyMaterial);
}

export function normalizeConnectionFields(input: {
	dialect: SqlDialect;
	host?: string | null;
	port?: number | null;
	dbName?: string | null;
	sqlitePath?: string | null;
}): {host: string | null; port: number | null; dbName: string | null; sqlitePath: string | null} {
	if (input.dialect === "sqlite") {
		const sqlitePath = input.sqlitePath?.trim();
		if (!sqlitePath) throw Object.assign(new Error("sqlite 数据库需要提供文件路径"), {statusCode: 400});
		return {host: null, port: null, dbName: null, sqlitePath};
	}
	const host = input.host?.trim();
	const dbName = input.dbName?.trim();
	if (!host) throw Object.assign(new Error("需要提供主机地址"), {statusCode: 400});
	if (!dbName) throw Object.assign(new Error("需要提供数据库名"), {statusCode: 400});
	const port = input.port || DEFAULT_PORTS[input.dialect];
	return {host, port: port ?? null, dbName, sqlitePath: null};
}

export function listProjects(): SqlProjectPublic[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT id, update_at, name, dialect, source, host, port, db_name, sqlite_path FROM sql_project ORDER BY update_at DESC`
		)
		.all() as Omit<ProjectRow, "schema_json">[];
	return rows.map((r) => ({
		id: r.id,
		name: r.name,
		dialect: r.dialect as SqlDialect,
		source: r.source as SqlProjectPublic["source"],
		host: r.host,
		port: r.port,
		dbName: r.db_name,
		sqlitePath: r.sqlite_path,
		updateAt: r.update_at
	}));
}

export function getProject(id: string): SqlProjectDetail {
	const row = getRow(id);
	if (!row) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	return rowToDetail(row);
}

export function createCustomProject(input: {name: string; dialect: SqlDialect}): SqlProjectDetail {
	const name = normalizeName(input.name);
	const dialect = assertValidDialect(input.dialect);
	assertUniqueProjectName(name);
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO sql_project (
				id, update_at, name, dialect, source, schema_json,
				host, port, db_name, sqlite_path, username_enc, password_enc
			) VALUES (?, ?, ?, ?, 'custom', ?, NULL, NULL, NULL, NULL, '', '')`
		)
		.run(id, now, name, dialect, JSON.stringify(EMPTY_SQL_SCHEMA));
	return getProject(id);
}

export function renameProject(id: string, name: string): SqlProjectPublic {
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	const normalized = normalizeName(name);
	assertUniqueProjectName(normalized, id);
	const now = unixNow();
	getVaultDb()
		.prepare(`UPDATE sql_project SET update_at = ?, name = ? WHERE id = ?`)
		.run(now, normalized, id);
	return rowToPublic(getRow(id)!);
}

export function deleteProject(id: string): void {
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	const db = getVaultDb();
	const active = getQuickSqlActive();
	const activeSnippetInProject =
		active.snippetId != null &&
		db.prepare(`SELECT 1 FROM sql_snippet WHERE id = ? AND project_id = ?`).get(active.snippetId, id) != null;
	db.prepare(`DELETE FROM sql_snippet WHERE project_id = ?`).run(id);
	db.prepare(`DELETE FROM sql_folder WHERE project_id = ?`).run(id);
	db.prepare(`DELETE FROM sql_project WHERE id = ?`).run(id);
	if (active.projectId === id) {
		setQuickSqlActive({projectId: null, snippetId: null});
	} else if (activeSnippetInProject) {
		setQuickSqlActive({projectId: active.projectId, snippetId: null});
	}
}

export function putCustomSchema(id: string, schema: SqlSchema): SqlProjectDetail {
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	if (existing.source !== "custom") {
		throw Object.assign(new Error("连库项目只能刷新结构"), {statusCode: 403});
	}
	const now = unixNow();
	getVaultDb()
		.prepare(`UPDATE sql_project SET update_at = ?, schema_json = ? WHERE id = ?`)
		.run(now, JSON.stringify(schema), id);
	return getProject(id);
}

export type CreateConnectionProjectInput = {
	name: string;
	dialect: SqlDialect;
	host?: string;
	port?: number;
	dbName?: string;
	sqlitePath?: string;
	username?: string;
	password?: string;
};

export function createConnectionProject(input: CreateConnectionProjectInput, schema: SqlSchema): SqlProjectDetail {
	requireVaultUnlocked();
	const name = normalizeName(input.name);
	const dialect = assertValidDialect(input.dialect);
	assertUniqueProjectName(name);
	const fields = normalizeConnectionFields(input);
	const keyMaterial = resolveActiveKeyMaterial();
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO sql_project (
				id, update_at, name, dialect, source, schema_json,
				host, port, db_name, sqlite_path, username_enc, password_enc
			) VALUES (?, ?, ?, ?, 'connection', ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			now,
			name,
			dialect,
			JSON.stringify(schema),
			fields.host,
			fields.port,
			fields.dbName,
			fields.sqlitePath,
			vaultEncrypt(input.username?.trim() ?? "", keyMaterial),
			vaultEncrypt(input.password ?? "", keyMaterial)
		);
	return getProject(id);
}

export type UpdateConnectionInput = {
	name: string;
	dialect: SqlDialect;
	host?: string;
	port?: number;
	dbName?: string;
	sqlitePath?: string;
	username?: string;
	password?: string;
};

export function updateConnection(id: string, input: UpdateConnectionInput): SqlProjectPublic {
	requireVaultUnlocked();
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	if (existing.source !== "connection") {
		throw Object.assign(new Error("仅连库项目支持修改连接信息"), {statusCode: 403});
	}
	const name = normalizeName(input.name);
	assertUniqueProjectName(name, id);
	const dialect = assertValidDialect(input.dialect);
	const fields = normalizeConnectionFields(input);
	const keyMaterial = resolveActiveKeyMaterial();
	const usernamePlain =
		input.username !== undefined && input.username.trim() !== ""
			? input.username.trim()
			: decryptOrEmpty(existing.username_enc, keyMaterial);
	const passwordPlain =
		input.password !== undefined && input.password !== ""
			? input.password
			: decryptOrEmpty(existing.password_enc, keyMaterial);
	const now = unixNow();
	getVaultDb()
		.prepare(
			`UPDATE sql_project SET
				update_at = ?, name = ?, dialect = ?, host = ?, port = ?, db_name = ?, sqlite_path = ?,
				username_enc = ?, password_enc = ?
			WHERE id = ?`
		)
		.run(
			now,
			name,
			dialect,
			fields.host,
			fields.port,
			fields.dbName,
			fields.sqlitePath,
			vaultEncrypt(usernamePlain, keyMaterial),
			vaultEncrypt(passwordPlain, keyMaterial),
			id
		);
	return rowToPublic(getRow(id)!);
}

export function replaceConnectionSchema(id: string, schema: SqlSchema): SqlProjectDetail {
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	if (existing.source !== "connection") {
		throw Object.assign(new Error("仅连库项目可替换结构"), {statusCode: 403});
	}
	const now = unixNow();
	getVaultDb()
		.prepare(`UPDATE sql_project SET update_at = ?, schema_json = ? WHERE id = ?`)
		.run(now, JSON.stringify(schema), id);
	return getProject(id);
}

export function getConnectionSecrets(id: string): {
	username: string;
	password: string;
	host: string | null;
	port: number | null;
	dbName: string | null;
	sqlitePath: string | null;
	dialect: SqlDialect;
} {
	requireVaultUnlocked();
	const existing = getRow(id);
	if (!existing) throw Object.assign(new Error("项目不存在"), {statusCode: 404});
	const keyMaterial = resolveActiveKeyMaterial();
	return {
		username: decryptOrEmpty(existing.username_enc, keyMaterial),
		password: decryptOrEmpty(existing.password_enc, keyMaterial),
		host: existing.host,
		port: existing.port,
		dbName: existing.db_name,
		sqlitePath: existing.sqlite_path,
		dialect: existing.dialect as SqlDialect
	};
}

/** Clears sql_project secrets in place; unlike redis/cos wipe, project rows (and schemas) are kept. */
export function clearSqlProjectSecrets(): void {
	getVaultDb().prepare(`UPDATE sql_project SET username_enc = '', password_enc = ''`).run();
}

export function reencryptAllSqlProjectSecrets(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const reencrypt = database.transaction(() => {
		const rows = database
			.prepare(`SELECT id, username_enc, password_enc FROM sql_project ORDER BY id`)
			.all() as {id: string; username_enc: string; password_enc: string}[];
		const now = unixNow();
		const update = database.prepare(
			`UPDATE sql_project SET username_enc = ?, password_enc = ?, update_at = ? WHERE id = ?`
		);
		for (const row of rows) {
			const usernameEnc = row.username_enc ? vaultEncrypt(vaultDecrypt(row.username_enc, fromKey), toKey) : "";
			const passwordEnc = row.password_enc ? vaultEncrypt(vaultDecrypt(row.password_enc, fromKey), toKey) : "";
			update.run(usernameEnc, passwordEnc, now, row.id);
		}
	});
	reencrypt();
}

export function getQuickSqlActive(): {projectId: string | null; snippetId: string | null} {
	const projectId = getConfigContent(CONFIG_ID_QUICK_SQL_PROJECT)?.trim() || null;
	const snippetId = getConfigContent(CONFIG_ID_QUICK_SQL_SNIPPET)?.trim() || null;
	return {projectId, snippetId};
}

export function setQuickSqlActive(input: {projectId: string | null; snippetId: string | null}): void {
	upsertConfig(CONFIG_ID_QUICK_SQL_PROJECT, input.projectId ?? "", QUICK_SQL_ACTIVE_PROJECT_NOTE);
	upsertConfig(CONFIG_ID_QUICK_SQL_SNIPPET, input.snippetId ?? "", QUICK_SQL_ACTIVE_SNIPPET_NOTE);
}
