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

/** node-sql-parser 的 `database` 选项值，用于 astify/sqlify。 */
export function parserDatabase(dialect: SqlDialect): "MySQL" | "PostgresQL" | "Sqlite" {
	const map: Record<SqlDialect, "MySQL" | "PostgresQL" | "Sqlite"> = {
		mysql: "MySQL",
		pgsql: "PostgresQL",
		sqlite: "Sqlite"
	};
	return map[dialect];
}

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
	/** `schemaToDdl(schema, dialect)`，与 schema 一起返回，避免前端重复实现生成器。 */
	ddl: string;
};
