import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/quickSql");

export type SqlDialect = "mysql" | "sqlite" | "pgsql";
export type SqlProjectSource = "connection" | "custom";
export type SqlForeignKeyAction = "CASCADE" | "RESTRICT" | "SET NULL" | "NO ACTION" | "SET DEFAULT";

export type SqlColumn = {
	name: string;
	type: string;
	nullable: boolean;
	comment: string;
	defaultValue: string | null;
};

export type SqlIndex = {
	name: string;
	columns: string[];
	unique: boolean;
};

export type SqlForeignKey = {
	name: string;
	columns: string[];
	refTable: string;
	refColumns: string[];
	onDelete: SqlForeignKeyAction;
	onUpdate: SqlForeignKeyAction;
};

export type SqlTable = {
	name: string;
	comment: string;
	columns: SqlColumn[];
	primaryKey: string[];
	indexes: SqlIndex[];
	foreignKeys: SqlForeignKey[];
};

export type SqlSchema = {
	tables: SqlTable[];
};

export type SqlProjectPublic = {
	id: string;
	name: string;
	dialect: SqlDialect;
	source: SqlProjectSource;
	host: string | null;
	port: number | null;
	dbName: string | null;
	sqlitePath: string | null;
	updateAt: number;
};

export type SqlProjectDetail = SqlProjectPublic & {
	schema: SqlSchema;
	/** 由后端 `schemaToDdl(schema, dialect)` 生成，DDL Tab 只读展示/初始化用，前端不重复实现生成器。 */
	ddl: string;
};

export type SqlFolder = {
	id: string;
	projectId: string;
	parentId: string | null;
	name: string;
	sortOrder: number;
	updateAt: number;
};

export type SqlSnippetMeta = {
	id: string;
	projectId: string;
	folderId: string | null;
	name: string;
	sortOrder: number;
	updateAt: number;
};

export type SqlSnippet = SqlSnippetMeta & {content: string};

export type SqlProjectCreateBody = {
	name: string;
	dialect: SqlDialect;
	source: SqlProjectSource;
	host?: string;
	port?: number;
	dbName?: string;
	sqlitePath?: string;
	username?: string;
	password?: string;
};

export type SqlProjectUpdateBody = {
	name?: string;
	dialect?: SqlDialect;
	host?: string;
	port?: number;
	dbName?: string;
	sqlitePath?: string;
	username?: string;
	password?: string;
};

export type SqlDiagnostic = {
	message: string;
	line: number | null;
};

export type SqlValidateResult = {
	ok: boolean;
	diagnostics: SqlDiagnostic[];
};

export type QuickSqlActive = {
	projectId: string | null;
	snippetId: string | null;
};

function listProjects() {
	return defaultInstance.get<SqlProjectPublic[]>(BASE + "/projects");
}

function createProject(body: SqlProjectCreateBody) {
	return defaultInstance.post<SqlProjectDetail>(BASE + "/projects", body);
}

function getProject(id: string) {
	return defaultInstance.get<SqlProjectDetail>(BASE + `/projects/${encodeURIComponent(id)}`);
}

function updateProject(id: string, body: SqlProjectUpdateBody) {
	return defaultInstance.put<SqlProjectPublic | SqlProjectDetail>(BASE + `/projects/${encodeURIComponent(id)}`, body);
}

function deleteProject(id: string) {
	return defaultInstance.delete<{ok: boolean}>(BASE + `/projects/${encodeURIComponent(id)}`);
}

function refreshSchema(id: string) {
	return defaultInstance.post<SqlProjectDetail>(BASE + `/projects/${encodeURIComponent(id)}/refresh-schema`);
}

function putSchema(id: string, schema: SqlSchema) {
	return defaultInstance.put<SqlProjectDetail>(BASE + `/projects/${encodeURIComponent(id)}/schema`, {schema});
}

function parseDdl(id: string, ddl: string) {
	return defaultInstance.post<SqlProjectDetail>(BASE + `/projects/${encodeURIComponent(id)}/parse-ddl`, {ddl});
}

function listTree(id: string) {
	return defaultInstance.get<{folders: SqlFolder[]; snippets: SqlSnippetMeta[]}>(
		BASE + `/projects/${encodeURIComponent(id)}/tree`
	);
}

function createFolder(id: string, body: {parentId?: string | null; name: string}) {
	return defaultInstance.post<SqlFolder>(BASE + `/projects/${encodeURIComponent(id)}/folders`, body);
}

function updateFolder(folderId: string, body: {name?: string; parentId?: string | null; sortOrder?: number}) {
	return defaultInstance.put<SqlFolder>(BASE + `/folders/${encodeURIComponent(folderId)}`, body);
}

function deleteFolder(folderId: string) {
	return defaultInstance.delete<{ok: boolean}>(BASE + `/folders/${encodeURIComponent(folderId)}`);
}

function createSnippet(id: string, body: {folderId?: string | null; name: string; content?: string}) {
	return defaultInstance.post<SqlSnippet>(BASE + `/projects/${encodeURIComponent(id)}/snippets`, body);
}

function getSnippet(snippetId: string) {
	return defaultInstance.get<SqlSnippet>(BASE + `/snippets/${encodeURIComponent(snippetId)}`);
}

function updateSnippet(
	snippetId: string,
	body: {name?: string; folderId?: string | null; content?: string; sortOrder?: number}
) {
	return defaultInstance.put<SqlSnippet>(BASE + `/snippets/${encodeURIComponent(snippetId)}`, body);
}

function deleteSnippet(snippetId: string) {
	return defaultInstance.delete<{ok: boolean}>(BASE + `/snippets/${encodeURIComponent(snippetId)}`);
}

function validateSql(id: string, sql: string) {
	return defaultInstance.post<SqlValidateResult>(BASE + `/projects/${encodeURIComponent(id)}/validate`, {sql});
}

function getActive() {
	return defaultInstance.get<QuickSqlActive>(BASE + "/active");
}

function setActive(body: QuickSqlActive) {
	return defaultInstance.put<QuickSqlActive>(BASE + "/active", body);
}

export default {
	listProjects,
	createProject,
	getProject,
	updateProject,
	deleteProject,
	refreshSchema,
	putSchema,
	parseDdl,
	listTree,
	createFolder,
	updateFolder,
	deleteFolder,
	createSnippet,
	getSnippet,
	updateSnippet,
	deleteSnippet,
	validateSql,
	getActive,
	setActive
};
