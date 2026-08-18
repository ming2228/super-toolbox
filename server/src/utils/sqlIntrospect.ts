import type Database from "better-sqlite3";
import type {SqlColumn, SqlForeignKey, SqlForeignKeyAction, SqlIndex, SqlSchema, SqlTable} from "./sqlTypes.js";

type SqliteMasterRow = {
	name: string;
};

type TableInfoRow = {
	cid: number;
	name: string;
	type: string;
	notnull: number;
	dflt_value: string | null;
	pk: number;
};

type IndexListRow = {
	seq: number;
	name: string;
	unique: number;
	origin: string;
	partial: number;
};

type IndexInfoRow = {
	seqno: number;
	cid: number;
	name: string | null;
};

type ForeignKeyListRow = {
	id: number;
	seq: number;
	table: string;
	from: string;
	to: string;
	on_update: string;
	on_delete: string;
	match: string;
};

/** 由调用方注入的只读查询函数，禁止在此模块内拼接/执行用户业务 SQL。 */
export type SqlRowsQuery = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

const FK_ACTIONS: SqlForeignKeyAction[] = ["CASCADE", "RESTRICT", "SET NULL", "NO ACTION", "SET DEFAULT"];

function normalizeForeignKeyAction(action: string | null | undefined): SqlForeignKeyAction {
	const upper = (action ?? "NO ACTION").toUpperCase();
	return (FK_ACTIONS as string[]).includes(upper) ? (upper as SqlForeignKeyAction) : "NO ACTION";
}

function quoteIdentifier(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

function readColumns(db: Database.Database, tableName: string): TableInfoRow[] {
	return db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all() as TableInfoRow[];
}

function buildColumns(columnRows: TableInfoRow[]): SqlColumn[] {
	return columnRows.map((col) => ({
		name: col.name,
		type: col.type,
		nullable: col.notnull === 0,
		comment: "",
		defaultValue: col.dflt_value
	}));
}

function buildPrimaryKey(columnRows: TableInfoRow[]): string[] {
	return columnRows
		.filter((col) => col.pk > 0)
		.sort((a, b) => a.pk - b.pk)
		.map((col) => col.name);
}

/**
 * sqlite auto-creates an unnamed `sqlite_autoindex_*` for `PRIMARY KEY` (origin `pk`) — that one
 * duplicates the table's declared primary key and must be skipped. But it also auto-creates one for
 * `UNIQUE(...)` column/table constraints (origin `u`) — that one is a real, otherwise-invisible
 * constraint and must be kept, just renamed to something stable (its own name is an sqlite internal
 * detail that can change across schema edits).
 */
function buildIndexes(db: Database.Database, tableName: string): SqlIndex[] {
	const indexListRows = db.prepare(`PRAGMA index_list(${quoteIdentifier(tableName)})`).all() as IndexListRow[];

	const indexes: SqlIndex[] = [];
	for (const indexRow of indexListRows) {
		const isAutoindex = indexRow.name.startsWith("sqlite_autoindex_");
		if (isAutoindex && indexRow.origin === "pk") {
			continue;
		}
		const infoRows = db.prepare(`PRAGMA index_info(${quoteIdentifier(indexRow.name)})`).all() as IndexInfoRow[];
		const columns = [...infoRows]
			.sort((a, b) => a.seqno - b.seqno)
			.map((row) => row.name)
			.filter((name): name is string => name !== null);
		const name = isAutoindex ? `uq_${tableName}_${columns.join("_")}` : indexRow.name;
		indexes.push({name, columns, unique: indexRow.unique === 1});
	}
	return indexes;
}

function buildForeignKeys(db: Database.Database, tableName: string): SqlForeignKey[] {
	const fkRows = db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(tableName)})`).all() as ForeignKeyListRow[];

	const groups = new Map<number, ForeignKeyListRow[]>();
	for (const row of fkRows) {
		const group = groups.get(row.id) ?? [];
		group.push(row);
		groups.set(row.id, group);
	}

	return [...groups.values()].map((group) => {
		const sorted = [...group].sort((a, b) => a.seq - b.seq);
		const [first] = sorted;
		const columns = sorted.map((row) => row.from);
		return {
			name: `fk_${tableName}_${columns.join("_")}`,
			columns,
			refTable: first.table,
			refColumns: sorted.map((row) => row.to),
			onDelete: normalizeForeignKeyAction(first.on_delete),
			onUpdate: normalizeForeignKeyAction(first.on_update)
		};
	});
}

function introspectTable(db: Database.Database, tableName: string): SqlTable {
	const columnRows = readColumns(db, tableName);
	return {
		name: tableName,
		comment: "",
		columns: buildColumns(columnRows),
		primaryKey: buildPrimaryKey(columnRows),
		indexes: buildIndexes(db, tableName),
		foreignKeys: buildForeignKeys(db, tableName)
	};
}

export function introspectSqlite(db: Database.Database): SqlSchema {
	const tableRows = db
		.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
		.all() as SqliteMasterRow[];

	return {
		tables: tableRows.map((row) => introspectTable(db, row.name))
	};
}

type MysqlTableRow = {
	TABLE_NAME: string;
	TABLE_COMMENT: string | null;
};

type MysqlColumnRow = {
	TABLE_NAME: string;
	COLUMN_NAME: string;
	COLUMN_TYPE: string;
	IS_NULLABLE: string;
	COLUMN_COMMENT: string | null;
	COLUMN_DEFAULT: string | null;
	COLUMN_KEY: string;
};

type MysqlStatisticsRow = {
	TABLE_NAME: string;
	INDEX_NAME: string;
	COLUMN_NAME: string;
	SEQ_IN_INDEX: number;
	NON_UNIQUE: number | string;
};

type MysqlKeyColumnUsageRow = {
	TABLE_NAME: string;
	CONSTRAINT_NAME: string;
	COLUMN_NAME: string;
	ORDINAL_POSITION: number;
	REFERENCED_TABLE_NAME: string | null;
	REFERENCED_COLUMN_NAME: string | null;
};

type MysqlReferentialConstraintRow = {
	CONSTRAINT_NAME: string;
	UPDATE_RULE: string;
	DELETE_RULE: string;
};

function groupBy<T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> {
	const groups = new Map<K, T[]>();
	for (const row of rows) {
		const group = groups.get(key(row)) ?? [];
		group.push(row);
		groups.set(key(row), group);
	}
	return groups;
}

/**
 * Reads MySQL schema via `information_schema` only, using parameterized queries
 * (`TABLE_SCHEMA = ?`, bound to `database`). Never executes user/business SQL.
 */
export async function introspectMysql(query: SqlRowsQuery, database: string): Promise<SqlSchema> {
	const tableRows = (await query(
		`SELECT TABLE_NAME, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'`,
		[database]
	)) as unknown as MysqlTableRow[];

	const columnRows = (await query(
		`SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_COMMENT, COLUMN_DEFAULT, COLUMN_KEY
		 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
		[database]
	)) as unknown as MysqlColumnRow[];

	const statisticsRows = (await query(
		`SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE
		 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND INDEX_NAME <> 'PRIMARY'
		 ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
		[database]
	)) as unknown as MysqlStatisticsRow[];

	const keyColumnRows = (await query(
		`SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, ORDINAL_POSITION, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
		 FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
		 ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
		[database]
	)) as unknown as MysqlKeyColumnUsageRow[];

	const referentialRows = (await query(
		`SELECT CONSTRAINT_NAME, UPDATE_RULE, DELETE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ?`,
		[database]
	)) as unknown as MysqlReferentialConstraintRow[];

	const referentialByName = new Map(referentialRows.map((row) => [row.CONSTRAINT_NAME, row]));
	const columnsByTable = groupBy(columnRows, (row) => row.TABLE_NAME);
	const statisticsByTable = groupBy(statisticsRows, (row) => row.TABLE_NAME);
	const keyColumnsByTable = groupBy(keyColumnRows, (row) => row.TABLE_NAME);

	const tables: SqlTable[] = tableRows.map((tableRow) => {
		const name = tableRow.TABLE_NAME;
		const tableColumnRows = columnsByTable.get(name) ?? [];

		const columns: SqlColumn[] = tableColumnRows.map((col) => ({
			name: col.COLUMN_NAME,
			type: col.COLUMN_TYPE,
			nullable: col.IS_NULLABLE === "YES",
			comment: col.COLUMN_COMMENT ?? "",
			defaultValue: col.COLUMN_DEFAULT ?? null
		}));

		const primaryKey = tableColumnRows.filter((col) => col.COLUMN_KEY === "PRI").map((col) => col.COLUMN_NAME);

		const indexGroups = groupBy(statisticsByTable.get(name) ?? [], (row) => row.INDEX_NAME);
		const indexes: SqlIndex[] = [...indexGroups.entries()].map(([indexName, rows]) => {
			const sorted = [...rows].sort((a, b) => a.SEQ_IN_INDEX - b.SEQ_IN_INDEX);
			return {
				name: indexName,
				columns: sorted.map((row) => row.COLUMN_NAME),
				unique: Number(sorted[0]?.NON_UNIQUE) === 0
			};
		});

		const fkGroups = groupBy(keyColumnsByTable.get(name) ?? [], (row) => row.CONSTRAINT_NAME);
		const foreignKeys: SqlForeignKey[] = [...fkGroups.entries()].map(([constraintName, rows]) => {
			const sorted = [...rows].sort((a, b) => a.ORDINAL_POSITION - b.ORDINAL_POSITION);
			const [first] = sorted;
			const referential = referentialByName.get(constraintName);
			return {
				name: constraintName,
				columns: sorted.map((row) => row.COLUMN_NAME),
				refTable: first.REFERENCED_TABLE_NAME ?? "",
				refColumns: sorted.map((row) => row.REFERENCED_COLUMN_NAME ?? ""),
				onDelete: normalizeForeignKeyAction(referential?.DELETE_RULE),
				onUpdate: normalizeForeignKeyAction(referential?.UPDATE_RULE)
			};
		});

		return {
			name,
			comment: tableRow.TABLE_COMMENT ?? "",
			columns,
			primaryKey,
			indexes,
			foreignKeys
		};
	});

	return {tables};
}

type PgTableRow = {
	table_name: string;
};

type PgColumnRow = {
	table_name: string;
	column_name: string;
	data_type: string;
	is_nullable: string;
	column_default: string | null;
};

type PgConstraintRow = {
	table_name: string;
	constraint_name: string;
	constraint_type: string;
};

type PgKeyColumnRow = {
	table_name: string;
	constraint_name: string;
	column_name: string;
	ordinal_position: number;
};

type PgReferentialRow = {
	constraint_name: string;
	unique_constraint_name: string | null;
	update_rule: string;
	delete_rule: string;
};

/**
 * Reads PostgreSQL schema via `information_schema` only (schema fixed to `public`,
 * `database` bound as `table_catalog = $1`). Never executes user/business SQL.
 */
export async function introspectPgsql(query: SqlRowsQuery, database: string): Promise<SqlSchema> {
	const tableRows = (await query(
		`SELECT table_name FROM information_schema.tables
		 WHERE table_catalog = $1 AND table_schema = 'public' AND table_type = 'BASE TABLE'`,
		[database]
	)) as unknown as PgTableRow[];

	const columnRows = (await query(
		`SELECT table_name, column_name, data_type, is_nullable, column_default
		 FROM information_schema.columns WHERE table_catalog = $1 AND table_schema = 'public'
		 ORDER BY table_name, ordinal_position`,
		[database]
	)) as unknown as PgColumnRow[];

	const constraintRows = (await query(
		`SELECT table_name, constraint_name, constraint_type FROM information_schema.table_constraints
		 WHERE table_catalog = $1 AND table_schema = 'public'`,
		[database]
	)) as unknown as PgConstraintRow[];

	const keyColumnRows = (await query(
		`SELECT table_name, constraint_name, column_name, ordinal_position
		 FROM information_schema.key_column_usage WHERE table_catalog = $1 AND table_schema = 'public'
		 ORDER BY table_name, constraint_name, ordinal_position`,
		[database]
	)) as unknown as PgKeyColumnRow[];

	const referentialRows = (await query(
		`SELECT constraint_name, unique_constraint_name, update_rule, delete_rule
		 FROM information_schema.referential_constraints WHERE constraint_catalog = $1 AND constraint_schema = 'public'`,
		[database]
	)) as unknown as PgReferentialRow[];

	const columnsByTable = groupBy(columnRows, (row) => row.table_name);
	const constraintsByTable = groupBy(constraintRows, (row) => row.table_name);
	// Postgres only requires constraint names to be unique *per table*, not per schema, so two
	// tables can each have (say) a `fk_uid` constraint — group by table+name, not name alone, or
	// their key_column_usage rows would be merged together.
	const keyColumnsByTableAndConstraint = groupBy(keyColumnRows, (row) => `${row.table_name}::${row.constraint_name}`);
	// Referenced-side (PK/UNIQUE on the *other* table) lookups can't be scoped to the current table,
	// so they fall back to a name-only map; this keeps the pre-existing (best-effort) behavior there.
	const keyColumnsByConstraint = groupBy(keyColumnRows, (row) => row.constraint_name);
	const referentialByConstraint = new Map(referentialRows.map((row) => [row.constraint_name, row]));

	const tables: SqlTable[] = tableRows.map((tableRow) => {
		const name = tableRow.table_name;
		const tableColumnRows = columnsByTable.get(name) ?? [];

		const columns: SqlColumn[] = tableColumnRows.map((col) => ({
			name: col.column_name,
			type: col.data_type,
			nullable: col.is_nullable === "YES",
			comment: "",
			defaultValue: col.column_default ?? null
		}));

		const tableConstraints = constraintsByTable.get(name) ?? [];

		/** Columns of a constraint owned by *this* table (PK / UNIQUE / FK's own columns). */
		const sortedColumnsOf = (constraintName: string) =>
			[...(keyColumnsByTableAndConstraint.get(`${name}::${constraintName}`) ?? [])].sort(
				(a, b) => a.ordinal_position - b.ordinal_position
			);
		/** Columns of a constraint that may be owned by a *different* table (FK's referenced side). */
		const sortedColumnsOfAnyTable = (constraintName: string) =>
			[...(keyColumnsByConstraint.get(constraintName) ?? [])].sort(
				(a, b) => a.ordinal_position - b.ordinal_position
			);

		const primaryKeyConstraint = tableConstraints.find((c) => c.constraint_type === "PRIMARY KEY");
		const primaryKey = primaryKeyConstraint
			? sortedColumnsOf(primaryKeyConstraint.constraint_name).map((row) => row.column_name)
			: [];

		const indexes: SqlIndex[] = tableConstraints
			.filter((c) => c.constraint_type === "UNIQUE")
			.map((c) => ({
				name: c.constraint_name,
				columns: sortedColumnsOf(c.constraint_name).map((row) => row.column_name),
				unique: true
			}));

		const foreignKeys: SqlForeignKey[] = tableConstraints
			.filter((c) => c.constraint_type === "FOREIGN KEY")
			.map((c) => {
				const rows = sortedColumnsOf(c.constraint_name);
				const referential = referentialByConstraint.get(c.constraint_name);
				const refRows = referential ? sortedColumnsOfAnyTable(referential.unique_constraint_name ?? "") : [];
				return {
					name: c.constraint_name,
					columns: rows.map((row) => row.column_name),
					refTable: refRows[0]?.table_name ?? "",
					refColumns: refRows.map((row) => row.column_name),
					onDelete: normalizeForeignKeyAction(referential?.delete_rule),
					onUpdate: normalizeForeignKeyAction(referential?.update_rule)
				};
			});

		return {
			name,
			comment: "",
			columns,
			primaryKey,
			indexes,
			foreignKeys
		};
	});

	return {tables};
}
