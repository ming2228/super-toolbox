import type {MysqlTransport} from "../../../../shared/databaseManager.js";

export interface MysqlConnectionConfig {
	host: string;
	port?: number;
	user: string;
	password: string;
	database: string;
	connId?: string;
	transport?: MysqlTransport;
}

export interface MysqlServerConfig {
	host: string;
	port?: number;
	user: string;
	password: string;
	connId?: string;
	transport?: MysqlTransport;
}

export interface DbMapping {
	sourceDatabase: string;
	targetDatabase: string;
	selection: MigrationSelection;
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

export interface NamedObject {
	name: string;
}

export interface SourceObjects {
	tables: TableInfo[];
	views: NamedObject[];
	procedures: NamedObject[];
	functions: NamedObject[];
	triggers: TriggerInfo[];
	events: NamedObject[];
}

export interface TableSelection {
	name: string;
	migrateSchema: boolean;
	migrateData: boolean;
	dataQuery?: string;
}

export interface MigrationSelection {
	tables: TableSelection[];
	views: string[];
	procedures: string[];
	functions: string[];
	triggers: string[];
	events: string[];
}

export type MigrateJobStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export type MigrateLogLevel = "info" | "warn" | "error" | "skip" | "success";

export interface MigrateLogEntry {
	index: number;
	ts: number;
	level: MigrateLogLevel;
	message: string;
}

export interface MigrateJob {
	id: string;
	status: MigrateJobStatus;
	phase: string;
	progress: {done: number; total: number};
	counts: {success: number; skip: number; fail: number};
	logs: MigrateLogEntry[];
	createdAt: number;
	finishedAt: number | null;
	error: string | null;
	cancelRequested: boolean;
}

export interface MigrateJobPublic {
	id: string;
	status: MigrateJobStatus;
	phase: string;
	progress: {done: number; total: number};
	counts: {success: number; skip: number; fail: number};
	logs: MigrateLogEntry[];
	createdAt: number;
	finishedAt: number | null;
	error: string | null;
}
