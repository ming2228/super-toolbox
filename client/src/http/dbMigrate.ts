import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/dbMigrate");

export interface MysqlServerConfig {
	host: string;
	port?: number;
	user: string;
	password: string;
	connId?: string;
}

export interface MysqlConnectionConfig extends MysqlServerConfig {
	database: string;
}

export interface TableInfo {
	name: string;
	engine: string | null;
	tableRows: number;
	dataLength: number;
	indexLength: number;
	comment: string;
}

export interface TriggerInfo {
	name: string;
	tableName: string;
}

export interface SourceObjects {
	tables: TableInfo[];
	views: {name: string}[];
	procedures: {name: string}[];
	functions: {name: string}[];
	triggers: TriggerInfo[];
	events: {name: string}[];
}

export interface TableSelection {
	name: string;
	migrateSchema: boolean;
	migrateData: boolean;
	dataQuery?: string;
}

export type ValidateDataQueryResult = {
	ok: true;
	mappedColumns: string[];
	extraColumns: string[];
	missingColumns: string[];
	userLimit: number | null;
};

export interface MigrationSelection {
	tables: TableSelection[];
	views: string[];
	procedures: string[];
	functions: string[];
	triggers: string[];
	events: string[];
}

export interface DbMapping {
	sourceDatabase: string;
	targetDatabase: string;
	selection: MigrationSelection;
}

export interface MigrateLogEntry {
	index: number;
	ts: number;
	level: string;
	message: string;
}

export interface MigrateJobPublic {
	id: string;
	status: string;
	phase: string;
	progress: {done: number; total: number};
	counts: {success: number; skip: number; fail: number};
	logs: MigrateLogEntry[];
	createdAt: number;
	finishedAt: number | null;
	error: string | null;
}

export function testConnection(connection: MysqlServerConfig | MysqlConnectionConfig) {
	return defaultInstance.post<{version: string}>(BASE + "/test-connection", {connection});
}

export function listDatabases(connection: MysqlServerConfig) {
	return defaultInstance.post<string[]>(BASE + "/databases", {connection});
}

export function listObjects(connection: MysqlConnectionConfig) {
	return defaultInstance.post<SourceObjects>(BASE + "/objects", {connection});
}

export function createJob(
	source: MysqlServerConfig,
	target: MysqlServerConfig,
	mappings: DbMapping[]
) {
	return defaultInstance.post<{jobId: string; autoSchemaTables: string[]}>(BASE + "/jobs", {
		source,
		target,
		mappings
	});
}

export function getJob(id: string, after?: number) {
	const q = after != null ? `?after=${after}` : "";
	return defaultInstance.get<MigrateJobPublic>(BASE + `/jobs/${id}${q}`);
}

export function cancelJob(id: string) {
	return defaultInstance.post<{ok: boolean}>(BASE + `/jobs/${id}/cancel`);
}

export function validateDataQuery(
	connection: MysqlConnectionConfig,
	table: string,
	sql: string
) {
	return defaultInstance.post<ValidateDataQueryResult>(BASE + "/validateDataQuery", {
		connection,
		table,
		sql
	});
}

export default {
	testConnection,
	listDatabases,
	listObjects,
	createJob,
	getJob,
	cancelJob,
	validateDataQuery
};
