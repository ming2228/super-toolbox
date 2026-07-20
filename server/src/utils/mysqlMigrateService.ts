import mysql, {type Connection, type RowDataPacket} from "mysql2/promise";
import type {
	MigrationSelection,
	MysqlConnectionConfig,
	SourceObjects,
	TableInfo
} from "../types/dbMigrate.js";

export function toPoolOptions(cfg: MysqlConnectionConfig) {
	return {
		host: cfg.host,
		port: cfg.port ?? 3306,
		user: cfg.user,
		password: cfg.password,
		database: cfg.database,
		multipleStatements: false
	};
}

async function createConnection(cfg: MysqlConnectionConfig): Promise<Connection> {
	return mysql.createConnection(toPoolOptions(cfg));
}

export async function testConnection(cfg: MysqlConnectionConfig): Promise<{version: string}> {
	const conn = await createConnection(cfg);
	try {
		const [rows] = await conn.query<RowDataPacket[]>("SELECT VERSION() AS version");
		return {version: String(rows[0]?.version ?? "")};
	} finally {
		await conn.end();
	}
}

export async function listObjects(cfg: MysqlConnectionConfig): Promise<SourceObjects> {
	const conn = await createConnection(cfg);
	try {
		const db = cfg.database;
		const [tables] = await conn.query<RowDataPacket[]>(
			`SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_ROWS AS tableRows,
			        DATA_LENGTH AS dataLength, INDEX_LENGTH AS indexLength, TABLE_COMMENT AS comment
			 FROM INFORMATION_SCHEMA.TABLES
			 WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
			 ORDER BY TABLE_NAME`,
			[db]
		);
		const [views] = await conn.query<RowDataPacket[]>(
			`SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
			[db]
		);
		const [procedures] = await conn.query<RowDataPacket[]>(
			`SELECT ROUTINE_NAME AS name FROM INFORMATION_SCHEMA.ROUTINES
			 WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'PROCEDURE' ORDER BY ROUTINE_NAME`,
			[db]
		);
		const [functions] = await conn.query<RowDataPacket[]>(
			`SELECT ROUTINE_NAME AS name FROM INFORMATION_SCHEMA.ROUTINES
			 WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'FUNCTION' ORDER BY ROUTINE_NAME`,
			[db]
		);
		const [triggers] = await conn.query<RowDataPacket[]>(
			`SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tableName
			 FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`,
			[db]
		);
		const [events] = await conn.query<RowDataPacket[]>(
			`SELECT EVENT_NAME AS name FROM INFORMATION_SCHEMA.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME`,
			[db]
		);

		return {
			tables: tables.map((t) => ({
				name: String(t.name),
				engine: t.engine == null ? null : String(t.engine),
				tableRows: Number(t.tableRows ?? 0),
				dataLength: Number(t.dataLength ?? 0),
				indexLength: Number(t.indexLength ?? 0),
				comment: String(t.comment ?? "")
			})) satisfies TableInfo[],
			views: views.map((v) => ({name: String(v.name)})),
			procedures: procedures.map((p) => ({name: String(p.name)})),
			functions: functions.map((f) => ({name: String(f.name)})),
			triggers: triggers.map((t) => ({name: String(t.name), tableName: String(t.tableName)})),
			events: events.map((e) => ({name: String(e.name)}))
		};
	} finally {
		await conn.end();
	}
}

export async function targetHasTable(conn: Connection, database: string, table: string): Promise<boolean> {
	const [rows] = await conn.query<RowDataPacket[]>(
		`SELECT 1 AS ok FROM INFORMATION_SCHEMA.TABLES
		 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE' LIMIT 1`,
		[database, table]
	);
	return rows.length > 0;
}

/** Auto-enable migrateSchema when migrateData and target missing table. Returns selection + notes. */
export async function normalizeSelection(
	sel: MigrationSelection,
	targetCfg: MysqlConnectionConfig
): Promise<{selection: MigrationSelection; autoSchemaTables: string[]}> {
	const conn = await createConnection(targetCfg);
	const autoSchemaTables: string[] = [];
	try {
		const tables = [];
		for (const t of sel.tables) {
			let migrateSchema = t.migrateSchema;
			if (t.migrateData && !migrateSchema) {
				const exists = await targetHasTable(conn, targetCfg.database, t.name);
				if (!exists) {
					migrateSchema = true;
					autoSchemaTables.push(t.name);
				}
			}
			if (migrateSchema || t.migrateData) {
				tables.push({...t, migrateSchema});
			}
		}
		return {selection: {...sel, tables}, autoSchemaTables};
	} finally {
		await conn.end();
	}
}
