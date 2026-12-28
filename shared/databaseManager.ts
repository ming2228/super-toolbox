export type DatabaseTable = {name: string; type: "table" | "view"};
export type DatabaseCatalog = {version: string; databases: string[]; tables: Record<string, DatabaseTable[]>};
export type DatabaseSearchResult = {databases: string[]; matches: (DatabaseTable & {database: string})[]};

export type DatabaseColumn = {
	name: string;
	type: string;
	dataType: string;
	nullable: boolean;
	defaultValue: string | null;
	extra: string;
	comment: string;
	writable: boolean;
};

export type DatabaseTableSchema = {
	type: DatabaseTable["type"];
	columns: DatabaseColumn[];
	primaryKey: string[];
	updateDeniedColumns?: string[];
};

export type DatabaseCell = string | null | {kind: "binary"; bytes: string} | {kind: "truncated"; text: string; textId?: string};
export type DatabaseRow = {cells: DatabaseCell[]; key?: string[]; editId?: string};
export type DatabasePage = {rows: DatabaseRow[]; hasNext: boolean; readOnly?: boolean; updateDeniedColumns?: string[]};
export const databaseUpdateDeniedMessage = "只读，不可更新";
export type DatabaseCellEdit = {session: string; editId: string; column: number; value: string};
export type DatabaseCellEditResult = {cell: DatabaseCell; pendingTransaction: boolean};
export type DatabaseEditColumn = Pick<DatabaseColumn, "type" | "dataType" | "nullable">;
export type DatabaseCellChange = {column: number; value: string | null};
export type DatabaseRowEdit = {editId: string; changes: DatabaseCellChange[]};
export type DatabaseCellEdits = {session: string; rows: DatabaseRowEdit[]};
export type DatabaseCellEditsResult = {
	rows: {editId: string; changes: {column: number; cell: DatabaseCell}[]}[];
	pendingTransaction: boolean;
};
export type TableJoin = "and" | "or";
export type TableCondition = {
	join?: TableJoin;
	column: string;
	op: "contains" | "excludes" | "starts" | "ends" | "eq" | "ne" | "gt" | "gte" | "lt" | "lte"
		| "between" | "null" | "notNull" | "empty" | "notEmpty" | "in" | "notIn";
	values: string[];
};
// A missing join inherits the parent mode for older saved filters.
export type TableFilter = {join?: TableJoin; mode: "all" | "any"; conditions: (TableCondition | TableFilter)[]};
export type DatabaseQuery = {page: number; size: number; where?: TableFilter; filterColumn?: string; filter?: string};
export type DatabaseFieldValue = {column: string; value: string | null};
export type DatabaseTarget = {connectionId: string; database: string; table: string};
export type DatabaseTableTab = DatabaseTarget & {id: number};
export type MysqlSsh = {
	host: string; port: number; user: string; fingerprint: string; auth: "password" | "key";
};

export type MysqlTransport = {tls?: boolean; ca?: string; serverPublicKey?: string; ssh?: MysqlSsh};
export type MysqlSettings = {
	readOnly?: boolean;
	transaction?: "auto" | "manual";
	switchSchema?: "auto" | "manual" | "disabled";
	databases?: string[] | null;
};

export type MysqlProfile = {
	id: string;
	name: string;
	host: string;
	port: number;
	user: string;
	updateAt: number;
	transport?: MysqlTransport;
	settings?: MysqlSettings;
};

export type DatabaseConsoleDraft = {sql: string; database: string | null};
export type DatabaseConsoleVersion = {id: number; generation: number};
export type DatabaseWorkspaceEntry = {kind: "table"; tab: DatabaseTableTab} | {kind: "query"; console: DatabaseConsole};
export const databaseConsoleNameLimit = 80;
export type DatabaseConsole = DatabaseConsoleDraft & DatabaseConsoleVersion & {connectionId: string; name: string};
export type DatabaseConsoleHistoryItem = {
	id: number;
	name: string;
	connectionName: string;
	connectionAvailable: boolean;
	database: string | null;
	closedAt: number;
	preview: string;
};

export type DatabaseColumnSource = {database: string; table: string; column: string; sourceSession?: string; temporary?: true};

/** Original table columns in result order, including the full primary key in table order. */
export type DatabaseRowSource = {database: string; table: string; schema: DatabaseTableSchema};
export type DatabaseExportSource = {alias?: string; table?: string; star: boolean};
export type DatabaseResultSet = {
	/** A single read-only page recovered without the original query batch. */
	restoredPage?: number;
	exportLayout?: DatabaseExportSource[] | null;
	rowSource?: DatabaseRowSource;
	statement: number;
	part: number;
	summary: string;
	sql?: string;
	autoLimit?: number;
	hasNext?: boolean;
	countable?: boolean;
	refreshable?: boolean;
	replayToken?: string;
	readOnly?: boolean;
	columns?: string[];
	/** MySQL base types in result order, independent of edit permissions. */
	columnTypes?: string[];
	columnSources?: (DatabaseColumnSource | null)[];
	rows?: DatabaseCell[][];
	editableColumns?: number[];
	editColumnTypes?: Record<number, DatabaseEditColumn>;
	updateDeniedColumns?: number[];
	editIds?: (string | null)[];
	rowCount?: number;
	affectedRows?: number;
	message?: string;
	error?: string;
	truncated?: boolean;
};

export const databaseQueryPageSize = 500;
export type DatabaseSqlRange = {from: number; to: number};
export type DatabaseSqlDiagnostic = DatabaseSqlRange & {message: string};
export type DatabaseStatementProgress = DatabaseSqlRange & {
	statement: number; status: "running" | "done" | "error"; elapsedMs?: number; message?: string;
};
export type DatabaseQueryResult = {batchId: string; results: DatabaseResultSet[]; elapsedMs: number; pendingTransaction: boolean;
	readOnly?: boolean; statementProgress?: DatabaseStatementProgress};
export type DatabaseQueryReplay = {countOnly?: boolean; session: string; index: number; page: number; sql: string; replayToken: string};
export type DatabaseQueryAction = "status" | "stop" | "ack" | "close";
export type DatabaseQueryRegistration = {state: "running"; retained?: boolean} | {state: "done"; stopped: true};
export type DatabaseQueryStatus<T> = {
	state: "running" | "stopping" | "done" | "error" | "missing";
	phase?: "connecting" | "executing";
	retained?: boolean;
	progress?: DatabaseStatementProgress;
	result?: T;
	error?: string;
	stopped?: boolean;
	reconnect?: boolean;
	ticket?: string;
};
export type DatabaseQueryRefresh = {result: DatabaseResultSet; page: number; elapsedMs: number; pendingTransaction: boolean};
export type DatabaseQueryPage = {columnTypes?: string[]; rows: DatabaseCell[][]; total: number; readOnly?: boolean; editIds?: (string | null)[]; updateDeniedColumns?: number[]};
export type DatabaseAutomaticQueryPage = {totalRows?: number; rowSource?: DatabaseRowSource; columns: string[]; columnTypes?: string[]; rows: DatabaseCell[][]; hasNext: boolean; truncated: boolean; pendingTransaction: boolean; readOnly?: boolean; editIds?: (string | null)[]; editColumnTypes?: DatabaseResultSet["editColumnTypes"]; updateDeniedColumns?: number[]};
export type DatabaseCollation = {charset: string; collation: string};
export type DatabaseDdlChange =
	| {kind: "database"; collation: string}
	| {kind: "comment"; comment: string}
	| {kind: "addColumn" | "changeColumn"; from?: string; name: string; dataType: string; nullable: boolean; comment: string; defaultValue?: string | null; autoIncrement?: boolean}
	| {kind: "dropColumn"; name: string}
	| {kind: "addIndex"; name: string; columns: string[]; unique: boolean}
	| {kind: "dropIndex"; name: string};

export type DatabaseDdl = {sql: string; comment: string; indexes: string[]};
export type DatabaseDdlDefinition = {target: DatabaseTarget; kind: "table" | "view" | "temporary"; sql: string; sourceSession?: string};
export const databaseDdlFailureMessage = "查询DDL失败";
export const databaseDdlBusyMessage = "会话忙碌中";
export type DatabaseDdlReference = {sql: string; position: number; database?: string; session?: string};
export type DatabaseDdlReferenceResult = {
	definition: DatabaseDdlDefinition | null;
	sessionDisconnected?: true;
	unavailable?: string;
};
export type DatabaseSqlAliasKind = "table" | "column" | "cte" | "derivedColumn";
export type DatabaseColumnDdl = {kind: "column"; target: DatabaseTarget; tableKind: DatabaseDdlDefinition["kind"]; sql?: string;
	column: Pick<DatabaseColumn, "name" | "type" | "nullable" | "defaultValue" | "comment" | "extra">};
export type DatabaseSqlHover = {from: number; to: number} & (
	| {kind: "table"; definition: DatabaseDdlDefinition}
	| DatabaseColumnDdl
	| {kind: "alias"; aliasKind: DatabaseSqlAliasKind; name: string; sql: string}
	| {kind: "unavailable"; message: string}
);

