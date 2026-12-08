import type {DatabaseConsole, DatabaseConsoleDraft, DatabaseConsoleHistoryItem, DatabaseConsoleVersion} from "../../../shared/databaseManager.js";
import {databaseError} from "./mysqlWorkbench.js";
import {getVaultDb} from "./vaultDb.js";

export function listOpenDatabaseConsolesWithTime(): (DatabaseConsole & {openedAt: number})[] {
	return getVaultDb().prepare(`
		SELECT q.id, q.generation, COALESCE(q.name, '查询 ' || q.id) AS name,
			q.connection_id AS connectionId, q.database_name AS database, q.sql, q.opened_at AS openedAt
		FROM database_console q JOIN mysql_conn c ON c.id = q.connection_id
		WHERE q.closed_at IS NULL ORDER BY q.opened_at, q.id
	`).all() as (DatabaseConsole & {openedAt: number})[];
}

export function listOpenDatabaseConsoles(): DatabaseConsole[] {
	return listOpenDatabaseConsolesWithTime().map(({openedAt, ...console}) => console);
}

export function listClosedDatabaseConsoles(): DatabaseConsoleHistoryItem[] {
	const items = getVaultDb().prepare(`
		SELECT q.id, COALESCE(q.name, '查询 ' || q.id) AS name, COALESCE(c.name, q.connection_name) AS connectionName,
			c.id IS NOT NULL AS connectionAvailable, q.database_name AS database,
			COALESCE(q.closed_at, q.opened_at) AS closedAt, SUBSTR(q.sql, 1, 240) AS preview
		FROM database_console q LEFT JOIN mysql_conn c ON c.id = q.connection_id
		WHERE q.closed_at IS NOT NULL OR c.id IS NULL ORDER BY closedAt DESC, q.id DESC
	`).all() as (Omit<DatabaseConsoleHistoryItem, "connectionAvailable"> & {connectionAvailable: number})[];
	return items.map((item) => ({...item, connectionAvailable: Boolean(item.connectionAvailable)}));
}

export function createDatabaseConsole(connectionId: string, draft: DatabaseConsoleDraft): DatabaseConsole {
	const row = getVaultDb().prepare(`
		INSERT INTO database_console (connection_id, connection_name, database_name, sql, opened_at)
		SELECT id, name, ?, ?, ? FROM mysql_conn WHERE id = ?
		RETURNING id, generation, COALESCE(name, '查询 ' || id) AS name, connection_id AS connectionId, database_name AS database, sql
	`).get(draft.database, draft.sql, Date.now(), connectionId) as DatabaseConsole | undefined;
	if (!row) databaseError(404, "数据库连接不存在");
	return row;
}

export function saveDatabaseConsole(id: number, generation: number, draft: DatabaseConsoleDraft): void {
	const result = getVaultDb().prepare(`
		UPDATE database_console SET database_name = ?, sql = ? WHERE id = ? AND generation = ? AND closed_at IS NULL
	`).run(draft.database, draft.sql, id, generation);
	if (!result.changes) databaseError(409, "查询控制台已被关闭、重新打开或删除");
}

export function renameDatabaseConsole(id: number, generation: number, name: string): void {
	const result = getVaultDb().prepare(`
		UPDATE database_console SET name = ? WHERE id = ? AND generation = ? AND closed_at IS NULL
	`).run(name, id, generation);
	if (!result.changes) databaseError(409, "查询控制台已被关闭、重新打开或删除");
}

export function closeDatabaseConsoles(consoles: DatabaseConsoleVersion[]): void {
	const db = getVaultDb();
	const archive = db.prepare(`
		UPDATE database_console SET closed_at = ?, generation = generation + 1 WHERE id = ? AND generation = ? AND closed_at IS NULL
	`);
	db.transaction(() => {
		const now = Date.now();
		for (const {id, generation} of consoles) archive.run(now, id, generation);
	})();
}

export function reopenDatabaseConsole(id: number): DatabaseConsole {
	const row = getVaultDb().prepare(`
		UPDATE database_console SET opened_at = CASE WHEN closed_at IS NULL THEN opened_at ELSE ? END, closed_at = NULL
		WHERE id = ? AND EXISTS (SELECT 1 FROM mysql_conn WHERE id = database_console.connection_id)
		RETURNING id, generation, COALESCE(name, '查询 ' || id) AS name, connection_id AS connectionId, database_name AS database, sql
	`).get(Date.now(), id) as DatabaseConsole | undefined;
	if (!row) databaseError(404, "查询控制台或原数据库连接不存在");
	return row;
}

export function deleteClosedDatabaseConsole(id: number): void {
	const result = getVaultDb().prepare(`
		DELETE FROM database_console WHERE id = ? AND (closed_at IS NOT NULL OR
			NOT EXISTS (SELECT 1 FROM mysql_conn WHERE id = database_console.connection_id))
	`).run(id);
	if (!result.changes) databaseError(409, "查询控制台已打开或已删除");
}
