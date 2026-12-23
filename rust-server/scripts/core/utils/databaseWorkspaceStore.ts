import {sharedMysqlNames} from "./connectionShares.js";
import type {DatabaseConsoleVersion, DatabaseTableTab, DatabaseTarget, DatabaseWorkspaceEntry} from "../../../../shared/databaseManager.js";
import {closeDatabaseConsoles, listOpenDatabaseConsolesWithTime} from "./databaseConsoleStore.js";
import {databaseError} from "./mysqlWorkbench.js";
import {getVaultDb} from "./vaultDb.js";

export function listDatabaseWorkspaceTabs(): DatabaseWorkspaceEntry[] {
	const tables = getVaultDb().prepare(`
		SELECT id, connection_id AS connectionId, database_name AS database, table_name AS "table", opened_at AS openedAt
		FROM database_table_tab
		UNION ALL
		SELECT -id, connection_id, database_name, table_name, opened_at
		FROM database_shared_table_tab
		WHERE connection_id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
		ORDER BY openedAt, id
	`).all(sharedMysqlNames()) as (DatabaseTableTab & {openedAt: number})[];
	const entries: {openedAt: number; entry: DatabaseWorkspaceEntry}[] = [
		...listOpenDatabaseConsolesWithTime().map(({openedAt, ...console}) => ({openedAt, entry: {kind: "query" as const, console}})),
		...tables.map(({openedAt, ...tab}) => ({openedAt, entry: {kind: "table" as const, tab}})),
	];
	return entries.sort((a, b) => a.openedAt - b.openedAt).map(({entry}) => entry);
}

export function openDatabaseTableTab({connectionId, database, table}: DatabaseTarget): DatabaseTableTab {
	// Shared tabs cannot reference a local mysql_conn row. Use negative IDs
	// to keep both sets of tabs addressable by the existing close operation.
	const shared = connectionId.startsWith("share-");
	const tab = getVaultDb().prepare(`
		INSERT INTO ${shared ? "database_shared_table_tab" : "database_table_tab"} (connection_id, database_name, table_name, opened_at)
		SELECT id, ?, ?, ? FROM ${shared
			? "(SELECT json_extract(value, '$[0]') AS id FROM json_each(?))"
			: "mysql_conn"} WHERE id = ?
		ON CONFLICT (connection_id, database_name, table_name) DO UPDATE SET table_name = excluded.table_name
		RETURNING ${shared ? "-id" : "id"} AS id, connection_id AS connectionId, database_name AS database, table_name AS "table"
	`).get(database, table, Date.now(), ...(shared ? [sharedMysqlNames()] : []), connectionId) as DatabaseTableTab | undefined;
	if (!tab) databaseError(404, "数据库连接不存在");
	return tab;
}

export function closeDatabaseWorkspaceTabs(consoles: DatabaseConsoleVersion[], tableTabs: number[]): void {
	const db = getVaultDb();
	const remove = db.prepare("DELETE FROM database_table_tab WHERE id = ?");
	const removeShared = db.prepare("DELETE FROM database_shared_table_tab WHERE id = ?");
	db.transaction(() => {
		if (consoles.length) closeDatabaseConsoles(consoles);
		for (const id of tableTabs) {
			if (id < 0) removeShared.run(-id);
			else remove.run(id);
		}
	})();
}
