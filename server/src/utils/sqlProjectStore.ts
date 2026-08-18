import {nextSnowflakeId} from "./snowflake.js";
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
import {EMPTY_SQL_SCHEMA, type SqlDialect, type SqlProjectDetail, type SqlProjectPublic, type SqlSchema} from "./sqlTypes.js";

const NAME_MAX = 255;
const DIALECTS: SqlDialect[] = ["mysql", "sqlite", "pgsql"];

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
};

function normalizeName(name: string): string {
	const n = name.trim();
	if (!n) throw Object.assign(new Error("名称不能为空"), {statusCode: 400});
	if (n.length > NAME_MAX) throw Object.assign(new Error("名称过长"), {statusCode: 400});
	return n;
}

function assertValidDialect(dialect: string): SqlDialect {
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
	return {
		...rowToPublic(row),
		schema: JSON.parse(row.schema_json) as SqlSchema
	};
}

function getRow(id: string): ProjectRow | null {
	return (
		(getVaultDb()
			.prepare(
				`SELECT id, update_at, name, dialect, source, schema_json, host, port, db_name, sqlite_path FROM sql_project WHERE id = ?`
			)
			.get(id) as ProjectRow | undefined) ?? null
	);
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

export function getQuickSqlActive(): {projectId: string | null; snippetId: string | null} {
	const projectId = getConfigContent(CONFIG_ID_QUICK_SQL_PROJECT)?.trim() || null;
	const snippetId = getConfigContent(CONFIG_ID_QUICK_SQL_SNIPPET)?.trim() || null;
	return {projectId, snippetId};
}

export function setQuickSqlActive(input: {projectId: string | null; snippetId: string | null}): void {
	upsertConfig(CONFIG_ID_QUICK_SQL_PROJECT, input.projectId ?? "", QUICK_SQL_ACTIVE_PROJECT_NOTE);
	upsertConfig(CONFIG_ID_QUICK_SQL_SNIPPET, input.snippetId ?? "", QUICK_SQL_ACTIVE_SNIPPET_NOTE);
}
