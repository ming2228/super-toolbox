import request from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";
import type {
	DatabaseCollation, DatabaseDdl, DatabaseDdlChange, DatabaseFieldValue, DatabasePage, DatabaseQuery,
	DatabaseQueryPage, DatabaseQueryResult, DatabaseTable, DatabaseTableSchema, DatabaseTarget, MysqlProfile, MysqlSettings, MysqlTransport
} from "../../../shared/databaseManager.ts";

export type LoginInput = {
	host: string; port: number; user: string; password?: string; transport?: MysqlTransport;
	settings?: MysqlSettings; sshSecret?: string;
};
export type ConnectionInput = LoginInput & {name: string};

const root = apiUrl("/databaseManager/connections");
const changes = {headers: {"X-Node-Tools-Database": "1"}};
const connection = (id: string) => `${root}/${encodeURIComponent(id)}`;
const tableParams = ({database, table}: DatabaseTarget) => ({database, table});
const rowUrl = (target: DatabaseTarget, suffix = "", session?: string) => {
	const query = new URLSearchParams(tableParams(target));
	if (session) query.set("session", session);
	return `${connection(target.connectionId)}/rows${suffix}?${query}`;
};

export default {
	list: () => request.get<MysqlProfile[]>(root),
	test: (params: LoginInput & {id?: string}) => request.post<{version: string; databases: string[]}>(`${root}/test`, params, changes),
	create: (form: ConnectionInput) => request.post<MysqlProfile>(root, form, changes),
	update: (id: string, form: ConnectionInput) => request.patch<MysqlProfile>(connection(id), form, changes),
	remove: (id: string) => request.delete<null>(connection(id), changes),
	databases: (id: string) => request.get<{version: string; databases: string[]}>(`${connection(id)}/databases`),
	tables: (id: string, database: string) => request.get<DatabaseTable[]>(`${connection(id)}/tables`, {database}),
	search: (id: string, q: string) => request.get<{databases: string[]; matches: (DatabaseTable & {database: string})[]}>(`${connection(id)}/search`, {q}),
	schema: (target: DatabaseTarget) => request.get<DatabaseTableSchema>(`${connection(target.connectionId)}/schema`, tableParams(target)),
	ddl: (target: DatabaseTarget) => request.get<DatabaseDdl>(`${connection(target.connectionId)}/ddl`, tableParams(target)),
	collations: (id: string, database: string) =>
		request.get<{current: string; entries: DatabaseCollation[]}>(`${connection(id)}/collations`, {database}),
	changeDdl: (id: string, database: string, table: string | undefined, change: DatabaseDdlChange, apply: boolean) =>
		request.post<{sql: string}>(`${connection(id)}/ddl`, {database, table, change, apply}, changes),
	completion: (id: string, database?: string) =>
		request.get<[string, string, string][]>(`${connection(id)}/completion`, database ? {database} : undefined),
	query: (id: string, session: string, sql: string, database?: string) =>
		request.post<DatabaseQueryResult>(`${connection(id)}/query`, {session, sql, database}, changes),
	queryPage: (id: string, session: string, batchId: string, index: number, page: number, size: number) =>
		request.get<DatabaseQueryPage>(`${connection(id)}/query/results/${encodeURIComponent(batchId)}`, {session, index, page, size}),
	session: (id: string, session: string, action: "commit" | "rollback" | "close") =>
		request.post<null>(`${connection(id)}/session`, {session, action}, changes),
	rows: (target: DatabaseTarget, query: DatabaseQuery, session?: string) => request.get<DatabasePage>(`${connection(target.connectionId)}/rows`, {
		...tableParams(target), page: query.page, size: query.size,
		...(session ? {session} : {}),
		...(query.filterColumn && query.filter ? {filterColumn: query.filterColumn, filter: query.filter} : {})
	}),
	insert: (target: DatabaseTarget, values: DatabaseFieldValue[], session?: string) => request.post<null>(rowUrl(target, "", session), {values}, changes),
	edit: (target: DatabaseTarget, key: string[], values: DatabaseFieldValue[], session?: string) =>
		request.patch<null>(rowUrl(target, "", session), {key, values}, changes),
	delete: (target: DatabaseTarget, key: string[], session?: string) => request.post<null>(rowUrl(target, "/delete", session), {key}, changes)
};
