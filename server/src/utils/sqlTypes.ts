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

export const EMPTY_SQL_SCHEMA: SqlSchema = {tables: []};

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
};
