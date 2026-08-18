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

function buildIndexes(db: Database.Database, tableName: string): SqlIndex[] {
	const indexListRows = db.prepare(`PRAGMA index_list(${quoteIdentifier(tableName)})`).all() as IndexListRow[];

	const indexes: SqlIndex[] = [];
	for (const indexRow of indexListRows) {
		if (indexRow.name.startsWith("sqlite_autoindex_")) {
			continue;
		}
		const infoRows = db.prepare(`PRAGMA index_info(${quoteIdentifier(indexRow.name)})`).all() as IndexInfoRow[];
		const columns = [...infoRows]
			.sort((a, b) => a.seqno - b.seqno)
			.map((row) => row.name)
			.filter((name): name is string => name !== null);
		indexes.push({name: indexRow.name, columns, unique: indexRow.unique === 1});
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
