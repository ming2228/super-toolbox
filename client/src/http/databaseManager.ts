import request from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";
import {managedQueryOptions} from "../utils/databaseQueryRun.ts";
import type {
	DatabaseQueryAction, DatabaseCellEdits, DatabaseCellEditsResult, DatabaseCollation, DatabaseColumnDdl, DatabaseColumnSource, DatabaseConsole, DatabaseConsoleDraft, DatabaseConsoleHistoryItem, DatabaseConsoleVersion,
	DatabaseDdl, DatabaseDdlChange, DatabaseDdlDefinition, DatabaseDdlReference, DatabaseDdlReferenceResult, DatabaseFieldValue, DatabasePage, DatabaseQuery,
	DatabaseQueryPage, DatabaseQueryRegistration, DatabaseQueryReplay, DatabaseQueryStatus, DatabaseSqlDiagnostic, DatabaseSqlHover,
	DatabaseCatalog, DatabaseSearchResult, DatabaseTable, DatabaseTableSchema, DatabaseTableTab, DatabaseTarget,
	DatabaseWorkspaceEntry, MysqlProfile, MysqlSettings, MysqlTransport
} from "../../../shared/databaseManager.ts";

export type LoginInput = {
	host: string; port: number; user: string; password?: string; transport?: MysqlTransport;
	settings?: MysqlSettings; sshSecret?: string;
};
export type ConnectionInput = LoginInput & {name: string};
export type DatabaseQueryRisk = {
	statement: number; sql: string; action: string; table?: string; reason: string;
	level: "low" | "medium" | "high"; count?: number; confirmation?: string;
	preview?: {columns: string[]; rows: (string | null)[][]};
};
export type DatabaseQueryPreflight = {ticket: string; risks: DatabaseQueryRisk[]; statementCount: number};
export type DatabaseQueryApproval = {riskTicket: string; confirmations: string[]};

const root = apiUrl("/databaseManager/connections");
const consoles = apiUrl("/databaseManager/query-consoles");
const workspace = apiUrl("/databaseManager/workspace-tabs");
const clipboard = apiUrl("/databaseManager/clipboard");
const changes = {headers: {"X-Super-Toolbox-Database": "1"}};
// Only the registration and control round trips are bounded. SQL runs independently.
const queryControl = {...changes, timeout: 8000};
const connection = (id: string) => `${root}/${encodeURIComponent(id)}`;
const tableParams = ({database, table}: DatabaseTarget) => ({database, table});
const rowUrl = (target: DatabaseTarget, suffix = "", session?: string) => {
	const query = new URLSearchParams(tableParams(target));
	if (session) query.set("session", session);
	return `${connection(target.connectionId)}/rows${suffix}?${query}`;
};

export default {
	saveClipboard: (cells: string[]) => request.put<null>(clipboard, {cells}, changes),
	resolveClipboard: (text: string) => request.post<string[] | null>(`${clipboard}/resolve`, {text}, changes),
	listWorkspaceTabs: () => request.get<DatabaseWorkspaceEntry[]>(workspace),
	openTableTab: (target: DatabaseTarget) => request.post<DatabaseTableTab>(`${workspace}/tables`, target, changes),
	closeWorkspaceTabs: (consoles: DatabaseConsoleVersion[], tableTabs: number[]) =>
		request.post<null>(`${workspace}/close`, {consoles, tableTabs}, changes),
	consoleHistory: () => request.get<DatabaseConsoleHistoryItem[]>(`${consoles}/history`),
	createConsole: (connectionId: string, draft: DatabaseConsoleDraft) =>
		request.post<DatabaseConsole>(consoles, {connectionId, ...draft}, changes),
	saveConsole: ({id, generation}: DatabaseConsoleVersion, draft: DatabaseConsoleDraft) =>
		request.patch<null>(`${consoles}/${id}`, {generation, ...draft}, changes),
	renameConsole: ({id, generation}: DatabaseConsoleVersion, name: string) =>
		request.patch<null>(`${consoles}/${id}/name`, {generation, name}, changes),
	reopenConsole: (id: number) => request.post<DatabaseConsole>(`${consoles}/${id}/reopen`, undefined, changes),
	deleteConsole: (id: number) => request.delete<null>(`${consoles}/${id}`, changes),
	list: () => request.get<MysqlProfile[]>(root),
	test: (params: LoginInput & {id?: string}) => request.post<{version: string; databases: string[]}>(`${root}/test`, params, changes),
	create: (form: ConnectionInput) => request.post<MysqlProfile>(root, form, changes),
	update: (id: string, form: ConnectionInput) => request.patch<MysqlProfile>(connection(id), form, changes),
	remove: (id: string) => request.delete<null>(connection(id), changes),
	databases: (id: string, signal?: AbortSignal) => request.get<{version: string; databases: string[]}>(`${connection(id)}/databases`, undefined, {signal}),
	tables: (id: string, database: string, signal?: AbortSignal) => request.get<DatabaseTable[]>(`${connection(id)}/tables`, {database}, {signal}),
	search: (id: string, q: string, signal: AbortSignal) => request.get<DatabaseSearchResult>(`${connection(id)}/search`, {q}, {signal}),
	catalog: (id: string, signal: AbortSignal) => request.get<DatabaseCatalog>(`${connection(id)}/catalog`, undefined, {signal}),
	schema: (target: DatabaseTarget) => request.get<DatabaseTableSchema>(`${connection(target.connectionId)}/schema`, tableParams(target)),
	cellText: (id: string, textId: string, session: string | undefined, signal: AbortSignal) =>
		request.get<{text: string}>(`${connection(id)}/cell-text/${encodeURIComponent(textId)}`, session ? {session} : undefined, {signal}),
	previewCellEdits: (id: string, input: DatabaseCellEdits) =>
		request.post<{sql: string}>(`${connection(id)}/cell-edits`, {...input, apply: false}, changes),
	deleteQueryRow: (id: string, session: string, editId: string) =>
		request.post<{pendingTransaction: boolean}>(`${connection(id)}/query/delete-row`, {session, editId}, changes),
	applyCellEdits: (id: string, input: DatabaseCellEdits) =>
		request.post<DatabaseCellEditsResult>(`${connection(id)}/cell-edits`, {...input, apply: true}, changes),

	ddl: (target: DatabaseTarget, refresh = false) => request.get<DatabaseDdl>(`${connection(target.connectionId)}/ddl`,
		{...tableParams(target), ...(refresh ? {refresh: "1"} : {})}),
	ddlDefinition: (target: DatabaseTarget, options: {session?: string; sourceSession?: string; refresh?: boolean} = {}, signal?: AbortSignal) =>
		request.get<DatabaseDdlDefinition>(`${connection(target.connectionId)}/ddl/definition`, {...tableParams(target), ...(options.session ? {session: options.session} : {}),
			...(options.sourceSession ? {sourceSession: options.sourceSession} : {}), ...(options.refresh ? {refresh: "1"} : {})}, {signal}),
	columnDdl: (id: string, {sourceSession, temporary, ...source}: DatabaseColumnSource, session: string | undefined, signal: AbortSignal) =>
		request.get<DatabaseColumnDdl>(`${connection(id)}/ddl/column`, {...source, ...((sourceSession && session) ? {sourceSession, session} : {}),
			...(temporary ? {temporary: "true"} : {})}, {signal}),
	ddlReference: (id: string, input: DatabaseDdlReference) => request.post<DatabaseDdlReferenceResult>(
		`${connection(id)}/ddl/reference`, input, changes),
	collations: (id: string, database: string) =>
		request.get<{current: string; entries: DatabaseCollation[]}>(`${connection(id)}/collations`, {database}),
	changeDdl: (id: string, database: string, table: string | undefined, change: DatabaseDdlChange, apply: boolean) =>
		request.post<{sql: string}>(`${connection(id)}/ddl`, {database, table, change, apply}, changes),
	completion: (id: string, database?: string) =>
		request.get<[string, string, string][]>(`${connection(id)}/completion`, database ? {database} : undefined),
	queryPreflight: (id: string, session: string, sql: string, database: string | undefined, signal: AbortSignal) =>
		request.post<DatabaseQueryPreflight>(`${connection(id)}/query/preflight`, {session, sql, database}, {...changes, signal}),
	query: (id: string, session: string, sql: string, database: string | undefined, runId: string, approval: DatabaseQueryApproval) =>
		request.post<DatabaseQueryRegistration>(`${connection(id)}/query`, {session, sql, database, runId, ...approval, ...managedQueryOptions()}, queryControl),
	queryControl: <T>(id: string, session: string, runId: string, action: DatabaseQueryAction, attach = false, signal?: AbortSignal, timeout = queryControl.timeout) =>
		request.post<DatabaseQueryStatus<T>>(`${connection(id)}/query/control`, {session, runId, action, attach}, {...queryControl, signal, timeout}),
	queryDiagnostics: (sql: string, signal: AbortSignal) =>
		request.post<DatabaseSqlDiagnostic[]>(apiUrl("/databaseManager/query/diagnostics"), {sql}, {...changes, signal}),
	sqlHover: (id: string, input: DatabaseDdlReference, signal: AbortSignal) =>
		request.post<DatabaseSqlHover | null>(`${connection(id)}/query/hover`, input, {...changes, signal}),
	queryPage: (id: string, session: string, batchId: string, index: number, page: number, size: number) =>
		request.get<DatabaseQueryPage>(`${connection(id)}/query/results/${encodeURIComponent(batchId)}`, {session, index, page, size}),
	replayQuery: (id: string, batchId: string, input: DatabaseQueryReplay, runId: string, kind: "page" | "refresh") =>
		request.post<DatabaseQueryRegistration>(`${connection(id)}/query/results/${encodeURIComponent(batchId)}${kind === "refresh" ? "/refresh" : ""}`,
			{...input, runId, ...managedQueryOptions()}, queryControl),
	session: (id: string, session: string, action: "commit" | "rollback" | "close") =>
		request.post<null>(`${connection(id)}/session`, {session, action}, changes),
	rows: (target: DatabaseTarget, query: DatabaseQuery, session?: string, previewSession?: string) => query.where
		? request.post<DatabasePage>(rowUrl(target, "/search", session) + "&" + new URLSearchParams({
			page: String(query.page), size: String(query.size), ...(previewSession ? {previewSession} : {})
		}), {where: query.where}, changes)
		: request.get<DatabasePage>(`${connection(target.connectionId)}/rows`, {
			...tableParams(target), page: query.page, size: query.size,
			...(session ? {session} : {}),
			...(previewSession ? {previewSession} : {}),
			...(query.filterColumn && query.filter ? {filterColumn: query.filterColumn, filter: query.filter} : {})
		}),
	insert: (target: DatabaseTarget, values: DatabaseFieldValue[], session?: string) => request.post<null>(rowUrl(target, "", session), {values}, changes),
	edit: (target: DatabaseTarget, key: string[], values: DatabaseFieldValue[], session: string, editId?: string) =>
		request.patch<null>(rowUrl(target, "", session), {key, values, editId}, changes),
	delete: (target: DatabaseTarget, key: string[], session: string, editId?: string) =>
		request.post<null>(rowUrl(target, "/delete", session), {key, editId}, changes)
};
