import {schema, columns} from "./schema.mjs";
import Database from "../../storage/native.js";

export const CONFIG_ID_USER_KEY_ENABLED = "user_key_enabled";
export const CONFIG_ID_USER_KEY_HINT = "user_key_hint";
export const CONFIG_ID_JSON_EDITOR_ACTIVE = "json_editor_active_file_id";
export const JSON_EDITOR_ACTIVE_NOTE = "JSON 编辑器当前打开的文件 id";
export const CONFIG_ID_QUICK_SQL_PROJECT = "quick_sql_active_project_id";
export const CONFIG_ID_QUICK_SQL_SNIPPET = "quick_sql_active_snippet_id";
export const CONFIG_ID_REDIS_KEY_FILTER = "redis_key_filter_preference";
export const CONFIG_ID_REDIS_SELECTED_DBS = "redis_selected_db_preferences";
export const QUICK_SQL_ACTIVE_PROJECT_NOTE = "快速 SQL 当前活动项目 id";
export const QUICK_SQL_ACTIVE_SNIPPET_NOTE = "快速 SQL 当前活动语句 id";
export const REDIS_KEY_FILTER_NOTE = "Redis Keys 搜索值及锁定状态";
export const REDIS_SELECTED_DBS_NOTE = "Redis 连接最近选择的 DB";
export const CIPHER_ID_CANARY = "test";
export const USER_KEY_ENABLED_NOTE = "1 用户已启用密钥、0 用户未启用密钥";
export const USER_KEY_HINT_NOTE = "用户密钥提示词（明文，可选）";
export const USER_KEY_HINT_MAX_LEN = 64;

let db: Database | null = null;

export function unixNow(): number {
	return Math.floor(Date.now() / 1000);
}

function seedDefaults(database: Database): void {
	const now = unixNow();
	database
		.prepare(
			`INSERT OR IGNORE INTO app_config (id, update_at, content, note) VALUES (?, ?, ?, ?)`
		)
		.run(CONFIG_ID_USER_KEY_ENABLED, now, "0", USER_KEY_ENABLED_NOTE);

	const row = database
		.prepare(`SELECT content, note FROM app_config WHERE id = ?`)
		.get(CONFIG_ID_USER_KEY_ENABLED) as {content: string | null; note: string | null} | undefined;

	if (!row) {
		return;
	}

	const updates: string[] = [];
	const params: (string | number)[] = [];

	if (row.content == null || row.content === "") {
		updates.push("content = ?");
		params.push("0");
	}
	if (row.note == null || row.note === "") {
		updates.push("note = ?");
		params.push(USER_KEY_ENABLED_NOTE);
	}

	if (updates.length > 0) {
		updates.push("update_at = ?");
		params.push(unixNow());
		params.push(CONFIG_ID_USER_KEY_ENABLED);
		database
			.prepare(`UPDATE app_config SET ${updates.join(", ")} WHERE id = ?`)
			.run(...params);
	}

	database
		.prepare(
			`INSERT OR IGNORE INTO app_config (id, update_at, content, note) VALUES (?, ?, ?, ?)`
		)
		.run(CONFIG_ID_JSON_EDITOR_ACTIVE, unixNow(), "", JSON_EDITOR_ACTIVE_NOTE);

	database
		.prepare(
			`INSERT OR IGNORE INTO app_config (id, update_at, content, note) VALUES (?, ?, ?, ?)`
		)
		.run(CONFIG_ID_QUICK_SQL_PROJECT, unixNow(), "", QUICK_SQL_ACTIVE_PROJECT_NOTE);

	database
		.prepare(
			`INSERT OR IGNORE INTO app_config (id, update_at, content, note) VALUES (?, ?, ?, ?)`
		)
		.run(CONFIG_ID_QUICK_SQL_SNIPPET, unixNow(), "", QUICK_SQL_ACTIVE_SNIPPET_NOTE);
}

function initSchema(database: Database): void {
	database.exec(schema);
	for (const [table,column,ddl] of columns) addColumnIfMissing(database, table, column, ddl);
	migrateRedisAccountDropHasFlags(database);
	migrateHttpRequestOpsColumns(database);
	seedDefaults(database);
}

function migrateHttpRequestOpsColumns(database: Database): void {
	migrateHttpInheritSkipLists(database);
	migrateHttpCaseMethodUrl(database);
}

function walkFolderAncestors(
	database: Database,
	collectionId: string,
	startFolderId: string | null
): string[] {
	const ancestors = [collectionId];
	if (!startFolderId) return ancestors;
	const seen = new Set<string>();
	let current: string | null = startFolderId;
	while (current) {
		if (seen.has(current)) break;
		seen.add(current);
		ancestors.push(current);
		const row = database
			.prepare(`SELECT parent_id FROM http_folder WHERE id = ?`)
			.get(current) as {parent_id: string | null} | undefined;
		current = row?.parent_id ?? null;
	}
	return ancestors;
}

function migrateInheritSkipList(
	database: Database,
	table: "http_folder" | "http_request",
	inheritColumn: "inherit_pre" | "inherit_post",
	skipColumn: "skip_inherit_pre_json" | "skip_inherit_post_json",
	startFromSelf: boolean
): void {
	if (table === "http_folder") {
		const rows = database
			.prepare(
				`SELECT id, collection_id, parent_id
				 FROM http_folder
				 WHERE ${inheritColumn} = 0 AND (${skipColumn} = '[]' OR ${skipColumn} = '')`
			)
			.all() as {
			id: string;
			collection_id: string;
			parent_id: string | null;
		}[];

		const updateSkip = database.prepare(
			`UPDATE http_folder SET ${skipColumn} = ?, ${inheritColumn} = 1 WHERE id = ?`
		);

		for (const row of rows) {
			const startId = startFromSelf ? row.parent_id : row.parent_id;
			const ancestors = walkFolderAncestors(database, row.collection_id, startId);
			updateSkip.run(JSON.stringify(ancestors), row.id);
		}
		return;
	}

	const rows = database
		.prepare(
			`SELECT id, collection_id, folder_id
			 FROM http_request
			 WHERE ${inheritColumn} = 0 AND (${skipColumn} = '[]' OR ${skipColumn} = '')`
		)
		.all() as {
		id: string;
		collection_id: string;
		folder_id: string | null;
	}[];

	const updateSkip = database.prepare(
		`UPDATE http_request SET ${skipColumn} = ?, ${inheritColumn} = 1 WHERE id = ?`
	);

	for (const row of rows) {
		const startId = startFromSelf ? row.folder_id : row.folder_id;
		const ancestors = walkFolderAncestors(database, row.collection_id, startId);
		updateSkip.run(JSON.stringify(ancestors), row.id);
	}
}

export function migrateHttpInheritSkipLists(database: Database): void {
	migrateInheritSkipList(database, "http_folder", "inherit_pre", "skip_inherit_pre_json", false);
	migrateInheritSkipList(database, "http_request", "inherit_pre", "skip_inherit_pre_json", true);
	migrateInheritSkipList(database, "http_folder", "inherit_post", "skip_inherit_post_json", false);
	migrateInheritSkipList(database, "http_request", "inherit_post", "skip_inherit_post_json", true);
}

export function migrateHttpCaseMethodUrl(database: Database): void {
	database.exec(`
		UPDATE http_request_case
		SET method = (SELECT method FROM http_request WHERE id = http_request_case.request_id),
		    url = (SELECT url FROM http_request WHERE id = http_request_case.request_id)
		WHERE EXISTS (SELECT 1 FROM http_request WHERE id = http_request_case.request_id)
	`);
}

function addColumnIfMissing(
	database: Database,
	table: string,
	column: string,
	ddl: string
): void {
	const cols = database.prepare(`PRAGMA table_info(${table})`).all() as {name: string}[];
	if (cols.some((c) => c.name === column)) return;
	database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

/** Drop legacy plaintext credential flags; presence is known only via decrypt. */
function migrateRedisAccountDropHasFlags(database: Database): void {
	const cols = database.prepare(`PRAGMA table_info(redis_account)`).all() as {name: string}[];
	const names = new Set(cols.map((c) => c.name));
	if (names.has("has_username")) {
		database.exec(`ALTER TABLE redis_account DROP COLUMN has_username`);
	}
	if (names.has("has_password")) {
		database.exec(`ALTER TABLE redis_account DROP COLUMN has_password`);
	}
}

export function ensureVaultDb(schemaReady = false): Database {
	if (!db) {
		db = new Database();
		if (!schemaReady) initSchema(db);
	}
	return db;
}

export function getVaultDb(): Database {
	return ensureVaultDb();
}

// The host owns the SQLite connection. Drop only this context’s adapter.
export function closeVaultDb(): void {
	db = null;
}

export function getConfigContent(id: string): string | null {
	const row = getVaultDb()
		.prepare(`SELECT content FROM app_config WHERE id = ?`)
		.get(id) as {content: string} | undefined;
	return row?.content ?? null;
}

export function upsertConfig(id: string, content: string, note: string): void {
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO app_config (id, update_at, content, note) VALUES (?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET update_at = excluded.update_at, content = excluded.content, note = excluded.note`
		)
		.run(id, now, content, note);
}

export function isUserKeyEnabled(): boolean {
	return getConfigContent(CONFIG_ID_USER_KEY_ENABLED) === "1";
}

export function setUserKeyEnabled(enabled: boolean): void {
	upsertConfig(CONFIG_ID_USER_KEY_ENABLED, enabled ? "1" : "0", USER_KEY_ENABLED_NOTE);
}

export function getRedisKeyFilterPreference(): {locked: boolean; value: string} {
	const content = getConfigContent(CONFIG_ID_REDIS_KEY_FILTER);
	if (!content) return {locked: false, value: ""};
	try {
		const parsed = JSON.parse(content) as {locked?: unknown; value?: unknown};
		return {
			locked: parsed.locked === true,
			value: typeof parsed.value === "string" ? parsed.value : ""
		};
	} catch {
		return {locked: false, value: ""};
	}
}

export function setRedisKeyFilterPreference(preference: {locked: boolean; value: string}): void {
	if (preference.value.length > 512) {
		throw Object.assign(new Error("Redis 搜索值最多 512 个字符"), {statusCode: 400});
	}
	upsertConfig(CONFIG_ID_REDIS_KEY_FILTER, JSON.stringify(preference), REDIS_KEY_FILTER_NOTE);
}

export function getRedisSelectedDbPreferences(): Record<string, number> {
	const content = getConfigContent(CONFIG_ID_REDIS_SELECTED_DBS);
	if (!content) return {};
	try {
		const parsed = JSON.parse(content) as Record<string, unknown>;
		return Object.fromEntries(
			Object.entries(parsed).filter(([, db]) => Number.isInteger(db) && (db as number) >= 0)
		) as Record<string, number>;
	} catch {
		return {};
	}
}

export function setRedisSelectedDbPreferences(preferences: Record<string, number>): void {
	const normalized = Object.fromEntries(
		Object.entries(preferences).filter(([, db]) => Number.isInteger(db) && db >= 0)
	);
	upsertConfig(CONFIG_ID_REDIS_SELECTED_DBS, JSON.stringify(normalized), REDIS_SELECTED_DBS_NOTE);
}

export function getUserKeyHint(): string | null {
	const content = getConfigContent(CONFIG_ID_USER_KEY_HINT);
	if (content == null || content === "") return null;
	return content;
}

export function normalizeUserKeyHint(hint: string): string {
	const trimmed = hint.trim();
	if (trimmed.length > USER_KEY_HINT_MAX_LEN) {
		throw Object.assign(new Error(`密钥提示最多 ${USER_KEY_HINT_MAX_LEN} 个字符`), {statusCode: 400});
	}
	return trimmed;
}

export function setUserKeyHint(hint: string): void {
	upsertConfig(CONFIG_ID_USER_KEY_HINT, normalizeUserKeyHint(hint), USER_KEY_HINT_NOTE);
}

export function clearUserKeyHint(): void {
	upsertConfig(CONFIG_ID_USER_KEY_HINT, "", USER_KEY_HINT_NOTE);
}

export function upsertCipher(id: string, ciphertext: string): void {
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO cipher_store (id, update_at, ciphertext) VALUES (?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET update_at = excluded.update_at, ciphertext = excluded.ciphertext`
		)
		.run(id, now, ciphertext);
}

export function getCipher(id: string): string | null {
	const row = getVaultDb()
		.prepare(`SELECT ciphertext FROM cipher_store WHERE id = ?`)
		.get(id) as {ciphertext: string} | undefined;
	return row?.ciphertext ?? null;
}

export function deleteCipher(id: string): void {
	getVaultDb().prepare(`DELETE FROM cipher_store WHERE id = ?`).run(id);
}

export function listCipherIds(opts?: {includeCanary?: boolean}): string[] {
	const includeCanary = opts?.includeCanary ?? false;
	const rows = includeCanary
		? (getVaultDb().prepare(`SELECT id FROM cipher_store ORDER BY id`).all() as {id: string}[])
		: (getVaultDb()
				.prepare(`SELECT id FROM cipher_store WHERE id != ? ORDER BY id`)
				.all(CIPHER_ID_CANARY) as {id: string}[]);
	return rows.map(r => r.id);
}

export function deleteAllCiphers(): void {
	getVaultDb().prepare(`DELETE FROM cipher_store`).run();
}

export function deleteAllMysqlConns(): void {
	getVaultDb().prepare(`DELETE FROM mysql_conn`).run();
}
