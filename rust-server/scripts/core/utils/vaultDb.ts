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
	database.exec(`
		CREATE TABLE IF NOT EXISTS app_config (
			id VARCHAR(32) PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			content TEXT NOT NULL,
			note TEXT
		);
		CREATE TABLE IF NOT EXISTS cipher_store (
			id VARCHAR(32) PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			ciphertext TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS mcp_key (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			hint TEXT NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			token_enc TEXT,
			enabled INTEGER NOT NULL,
			permissions TEXT NOT NULL,
			created_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS mcp_mysql_routine (
			connection_id TEXT NOT NULL REFERENCES mysql_conn(id) ON DELETE CASCADE,
			schema_name TEXT NOT NULL,
			routine_name TEXT NOT NULL,
			routine_kind TEXT NOT NULL,
			key_id TEXT NOT NULL REFERENCES mcp_key(id) ON DELETE CASCADE,
			fingerprint TEXT NOT NULL,
			PRIMARY KEY (connection_id, schema_name, routine_name, routine_kind)
		);
		CREATE TABLE IF NOT EXISTS redis_account (
			id TEXT PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			name TEXT NOT NULL,
			host TEXT NOT NULL,
			port INTEGER NOT NULL,
			db INTEGER NOT NULL DEFAULT 0,
			tls INTEGER NOT NULL DEFAULT 0,
			key_delimiter TEXT,
			username_enc TEXT NOT NULL,
			password_enc TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_redis_account_name ON redis_account(name);
		CREATE TABLE IF NOT EXISTS cos_account (
			id TEXT PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			name TEXT NOT NULL,
			secret_id_enc TEXT NOT NULL,
			secret_key_enc TEXT NOT NULL,
			custom_domain TEXT NOT NULL DEFAULT '{}'
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_cos_account_name ON cos_account(name);
		CREATE TABLE IF NOT EXISTS json_edit (
			id TEXT PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			name TEXT NOT NULL,
			json_text TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_json_edit_name ON json_edit(name);
		CREATE TABLE IF NOT EXISTS json_edit_upload (
			id TEXT PRIMARY KEY NOT NULL,
			touched INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS json_edit_chunk (
			file_id TEXT NOT NULL,
			part INTEGER NOT NULL CHECK (part >= 0),
			bytes INTEGER NOT NULL,
			kind TEXT NOT NULL,
			content TEXT NOT NULL,
			PRIMARY KEY (file_id, part)
		);
		CREATE TRIGGER IF NOT EXISTS json_edit_delete_chunks AFTER DELETE ON json_edit
		BEGIN
			DELETE FROM json_edit_chunk WHERE file_id = OLD.id;
		END;
		CREATE TABLE IF NOT EXISTS mind_map (
			id TEXT PRIMARY KEY NOT NULL,
			name TEXT NOT NULL,
			topics_json TEXT NOT NULL,
			revision INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS diagram_sequence (
			kind TEXT PRIMARY KEY NOT NULL,
			last_number INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS sql_project (
			id TEXT PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			name TEXT NOT NULL,
			dialect TEXT NOT NULL,
			source TEXT NOT NULL,
			schema_json TEXT NOT NULL,
			host TEXT,
			port INTEGER,
			db_name TEXT,
			sqlite_path TEXT,
			username_enc TEXT NOT NULL DEFAULT '',
			password_enc TEXT NOT NULL DEFAULT ''
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_sql_project_name ON sql_project(name);
		CREATE TABLE IF NOT EXISTS sql_folder (
			id TEXT PRIMARY KEY NOT NULL,
			project_id TEXT NOT NULL,
			parent_id TEXT,
			name TEXT NOT NULL,
			sort_order INTEGER NOT NULL,
			update_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS sql_snippet (
			id TEXT PRIMARY KEY NOT NULL,
			project_id TEXT NOT NULL,
			folder_id TEXT,
			name TEXT NOT NULL,
			content TEXT NOT NULL,
			sort_order INTEGER NOT NULL,
			update_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS mysql_conn (
			id TEXT PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			name TEXT NOT NULL,
			host TEXT NOT NULL,
			port INTEGER NOT NULL,
			user TEXT NOT NULL,
			password_enc TEXT NOT NULL,
			transport_json TEXT NOT NULL DEFAULT '{}'
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_mysql_conn_name ON mysql_conn(name);
		CREATE TABLE IF NOT EXISTS database_table_tab (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			connection_id TEXT NOT NULL REFERENCES mysql_conn(id) ON DELETE CASCADE,
			database_name TEXT NOT NULL,
			table_name TEXT NOT NULL,
			opened_at INTEGER NOT NULL,
			UNIQUE (connection_id, database_name, table_name)
		);
		CREATE TABLE IF NOT EXISTS database_shared_table_tab (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			connection_id TEXT NOT NULL,
			database_name TEXT NOT NULL,
			table_name TEXT NOT NULL,
			opened_at INTEGER NOT NULL,
			UNIQUE (connection_id, database_name, table_name)
		);
		CREATE TABLE IF NOT EXISTS database_console (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			generation INTEGER NOT NULL DEFAULT 1,
			name TEXT,
			connection_id TEXT NOT NULL,
			connection_name TEXT NOT NULL,
			database_name TEXT,
			sql TEXT NOT NULL,
			opened_at INTEGER NOT NULL,
			closed_at INTEGER
		);
		CREATE TABLE IF NOT EXISTS database_grid_clipboard (
			client_key TEXT PRIMARY KEY NOT NULL,
			cells_enc TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS http_collection (
			id TEXT PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			name TEXT NOT NULL UNIQUE,
			mock_enabled INTEGER NOT NULL DEFAULT 0,
			mock_port INTEGER NOT NULL DEFAULT 18080,
			pre_ops_json TEXT NOT NULL DEFAULT '[]',
			post_ops_json TEXT NOT NULL DEFAULT '[]',
			headers_json TEXT NOT NULL DEFAULT '[]',
			swagger_source_url TEXT,
			swagger_basic_username TEXT,
			swagger_basic_password_enc TEXT
		);
		CREATE TABLE IF NOT EXISTS http_folder (
			id TEXT PRIMARY KEY NOT NULL,
			collection_id TEXT NOT NULL,
			parent_id TEXT,
			name TEXT NOT NULL,
			sort_order INTEGER NOT NULL,
			update_at INTEGER NOT NULL,
			pre_ops_json TEXT NOT NULL DEFAULT '[]',
			post_ops_json TEXT NOT NULL DEFAULT '[]',
			inherit_pre INTEGER NOT NULL DEFAULT 1,
			inherit_post INTEGER NOT NULL DEFAULT 1,
			headers_json TEXT NOT NULL DEFAULT '[]',
			skip_inherit_pre_json TEXT NOT NULL DEFAULT '[]',
			skip_inherit_post_json TEXT NOT NULL DEFAULT '[]',
			skip_inherit_headers_json TEXT NOT NULL DEFAULT '[]'
		);
		CREATE TABLE IF NOT EXISTS http_request (
			id TEXT PRIMARY KEY NOT NULL,
			collection_id TEXT NOT NULL,
			folder_id TEXT,
			name TEXT NOT NULL,
			method TEXT NOT NULL,
			url TEXT NOT NULL,
			query_json TEXT NOT NULL,
			headers_json TEXT NOT NULL,
			body_mode TEXT NOT NULL,
			body_text TEXT NOT NULL,
			auth_mode TEXT NOT NULL,
			auth_json TEXT NOT NULL,
			pre_script TEXT NOT NULL,
			post_script TEXT NOT NULL,
			description TEXT NOT NULL,
			example_status INTEGER,
			example_headers TEXT,
			example_body TEXT,
			timeout_ms INTEGER NOT NULL DEFAULT 30000,
			pre_ops_json TEXT NOT NULL DEFAULT '[]',
			post_ops_json TEXT NOT NULL DEFAULT '[]',
			assertions_json TEXT NOT NULL DEFAULT '[]',
			inherit_pre INTEGER NOT NULL DEFAULT 1,
			inherit_post INTEGER NOT NULL DEFAULT 1,
			path_json TEXT NOT NULL DEFAULT '[]',
			form_items_json TEXT NOT NULL DEFAULT '[]',
			body_example TEXT NOT NULL DEFAULT '',
			update_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS http_request_case (
			id TEXT PRIMARY KEY NOT NULL,
			request_id TEXT NOT NULL,
			name TEXT NOT NULL,
			sort_order INTEGER NOT NULL,
			method TEXT NOT NULL,
			url TEXT NOT NULL,
			query_json TEXT NOT NULL,
			headers_json TEXT NOT NULL,
			body_mode TEXT NOT NULL,
			body_text TEXT NOT NULL,
			auth_mode TEXT NOT NULL,
			auth_json TEXT NOT NULL,
			timeout_ms INTEGER NOT NULL,
			pre_ops_json TEXT NOT NULL,
			post_ops_json TEXT NOT NULL,
			assertions_json TEXT NOT NULL,
			pre_script TEXT NOT NULL,
			post_script TEXT NOT NULL,
			path_json TEXT NOT NULL DEFAULT '[]',
			form_items_json TEXT NOT NULL DEFAULT '[]',
			body_example TEXT NOT NULL DEFAULT '',
			update_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS http_environment (
			id TEXT PRIMARY KEY NOT NULL,
			name TEXT NOT NULL UNIQUE,
			cookie_auto INTEGER NOT NULL DEFAULT 1,
			update_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS http_env_var (
			id TEXT PRIMARY KEY NOT NULL,
			environment_id TEXT NOT NULL,
			key TEXT NOT NULL,
			value TEXT NOT NULL,
			value_enc TEXT NOT NULL,
			is_secret INTEGER NOT NULL,
			update_at INTEGER NOT NULL,
			UNIQUE(environment_id, key)
		);
		CREATE TABLE IF NOT EXISTS http_env_var_default (
			id TEXT PRIMARY KEY NOT NULL,
			key TEXT NOT NULL UNIQUE,
			value TEXT NOT NULL,
			value_enc TEXT NOT NULL,
			update_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS http_collection_var (
			id TEXT PRIMARY KEY NOT NULL,
			collection_id TEXT NOT NULL,
			key TEXT NOT NULL,
			value TEXT NOT NULL,
			value_enc TEXT NOT NULL,
			is_secret INTEGER NOT NULL,
			update_at INTEGER NOT NULL,
			UNIQUE(collection_id, key)
		);
		CREATE TABLE IF NOT EXISTS http_app_state (
			id TEXT PRIMARY KEY NOT NULL CHECK (id = 'default'),
			environment_id TEXT
		);
		CREATE TABLE IF NOT EXISTS http_cookie (
			id TEXT PRIMARY KEY NOT NULL,
			environment_id TEXT NOT NULL,
			name TEXT NOT NULL,
			value TEXT NOT NULL,
			domain TEXT NOT NULL,
			path TEXT NOT NULL,
			expires_at INTEGER
		);
		CREATE TABLE IF NOT EXISTS http_send_log (
			id TEXT PRIMARY KEY NOT NULL,
			method TEXT NOT NULL,
			url TEXT NOT NULL,
			status INTEGER,
			duration_ms INTEGER,
			created_at INTEGER NOT NULL,
			snapshot_json TEXT,
			request_id TEXT,
			case_id TEXT,
			response_enc TEXT
		);
		CREATE TABLE IF NOT EXISTS http_loop_config (
			id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
			request_id TEXT NOT NULL,
			case_id TEXT,
			config_version INTEGER NOT NULL DEFAULT 1,
			config_enc TEXT NOT NULL,
			update_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS http_loadtest (
			id TEXT PRIMARY KEY NOT NULL,
			name TEXT NOT NULL,
			sort_order INTEGER NOT NULL,
			update_at INTEGER NOT NULL,
			vu_target INTEGER NOT NULL,
			ramp_seconds INTEGER NOT NULL,
			duration_seconds INTEGER,
			max_requests INTEGER
		);
		CREATE TABLE IF NOT EXISTS http_loadtest_step (
			id TEXT PRIMARY KEY NOT NULL,
			loadtest_id TEXT NOT NULL,
			sort_order INTEGER NOT NULL,
			kind TEXT NOT NULL,
			request_id TEXT,
			case_id TEXT,
			name TEXT NOT NULL DEFAULT '',
			method TEXT NOT NULL DEFAULT 'GET',
			url TEXT NOT NULL DEFAULT '',
			path_json TEXT NOT NULL DEFAULT '[]',
			query_json TEXT NOT NULL DEFAULT '[]',
			headers_json TEXT NOT NULL DEFAULT '[]',
			form_items_json TEXT NOT NULL DEFAULT '[]',
			body_mode TEXT NOT NULL DEFAULT 'none',
			body_text TEXT NOT NULL DEFAULT '',
			auth_mode TEXT NOT NULL DEFAULT 'none',
			auth_json TEXT NOT NULL DEFAULT '{}',
			timeout_ms INTEGER NOT NULL DEFAULT 30000,
			pre_ops_json TEXT NOT NULL DEFAULT '[]',
			assertions_json TEXT NOT NULL DEFAULT '[]',
			pre_run_json TEXT NOT NULL DEFAULT '[]',
			post_ops_json TEXT NOT NULL DEFAULT '[]',
			post_run_json TEXT NOT NULL DEFAULT '[]'
		);
		CREATE TABLE IF NOT EXISTS http_loadtest_report (
			id TEXT PRIMARY KEY NOT NULL,
			loadtest_id TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			finished_at INTEGER NOT NULL,
			status TEXT NOT NULL,
			environment_name TEXT,
			config_snapshot_json TEXT NOT NULL,
			summary_json TEXT NOT NULL,
			series_json TEXT NOT NULL,
			samples_json TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS git_repo (
			id TEXT PRIMARY KEY NOT NULL,
			update_at INTEGER NOT NULL,
			name TEXT NOT NULL,
			path TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_git_repo_path ON git_repo(path);
		CREATE TABLE IF NOT EXISTS git_https_account (
			id TEXT PRIMARY KEY NOT NULL,
			origin TEXT NOT NULL,
			username TEXT NOT NULL,
			is_default INTEGER NOT NULL DEFAULT 0,
			UNIQUE(origin, username)
		);
		CREATE UNIQUE INDEX IF NOT EXISTS git_https_default ON git_https_account(origin) WHERE is_default = 1;
		CREATE TABLE IF NOT EXISTS git_https_choice (
			repo TEXT NOT NULL,
			remote TEXT NOT NULL,
			url TEXT NOT NULL,
			selection TEXT NOT NULL,
			PRIMARY KEY(repo,remote)
		);
		CREATE INDEX IF NOT EXISTS git_https_selected ON git_https_choice(selection);
	`);
	addColumnIfMissing(database, "json_edit", "large", "TEXT");
	addColumnIfMissing(database, "git_repo", "remote_digest", "TEXT");
	addColumnIfMissing(database, "git_https_account", "test_url", "TEXT NOT NULL DEFAULT ''");
	addColumnIfMissing(database, "git_https_account", "verified", "INTEGER NOT NULL DEFAULT 0");
	migrateRedisAccountDropHasFlags(database);
	migrateHttpRequestOpsColumns(database);
	addColumnIfMissing(database, "mcp_key", "token_enc", "TEXT");
	addColumnIfMissing(database, "mind_map", "kind", "TEXT NOT NULL DEFAULT 'mind-map'");
	addColumnIfMissing(database, "mind_map", "flow_json", "TEXT");
	addColumnIfMissing(database, "mysql_conn", "transport_json", "TEXT NOT NULL DEFAULT '{}'");
	addColumnIfMissing(database, "mysql_conn", "settings_json", "TEXT NOT NULL DEFAULT '{}'");
	addColumnIfMissing(database, "mysql_conn", "ssh_secret_enc", "TEXT NOT NULL DEFAULT ''");
	addColumnIfMissing(database, "database_console", "generation", "INTEGER NOT NULL DEFAULT 1");
	addColumnIfMissing(database, "database_console", "name", "TEXT");
	seedDefaults(database);
}

function migrateHttpRequestOpsColumns(database: Database): void {
	addColumnIfMissing(database, "http_request", "pre_ops_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request", "post_ops_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request", "assertions_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request", "inherit_pre", `INTEGER NOT NULL DEFAULT 1`);
	addColumnIfMissing(database, "http_request", "inherit_post", `INTEGER NOT NULL DEFAULT 1`);
	addColumnIfMissing(database, "http_collection", "pre_ops_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_collection", "post_ops_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_folder", "pre_ops_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_folder", "post_ops_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_folder", "inherit_pre", `INTEGER NOT NULL DEFAULT 1`);
	addColumnIfMissing(database, "http_folder", "inherit_post", `INTEGER NOT NULL DEFAULT 1`);
	addColumnIfMissing(database, "http_collection", "headers_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_collection", "swagger_source_url", "TEXT");
	addColumnIfMissing(database, "http_collection", "swagger_basic_username", "TEXT");
	addColumnIfMissing(database, "http_collection", "swagger_basic_password_enc", "TEXT");
	addColumnIfMissing(database, "http_folder", "headers_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_folder", "skip_inherit_pre_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_folder", "skip_inherit_post_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_folder", "skip_inherit_headers_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request", "skip_inherit_pre_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request", "skip_inherit_post_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request", "skip_inherit_headers_json", `TEXT NOT NULL DEFAULT '[]'`);
	migrateHttpInheritSkipLists(database);
	migrateHttpCaseMethodUrl(database);
	addColumnIfMissing(database, "http_send_log", "snapshot_json", "TEXT");
	addColumnIfMissing(database, "http_send_log", "request_id", "TEXT");
	addColumnIfMissing(database, "http_send_log", "case_id", "TEXT");
	addColumnIfMissing(database, "http_send_log", "response_enc", "TEXT");
	addColumnIfMissing(database, "http_request", "path_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request", "form_items_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request_case", "path_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request_case", "form_items_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_request", "body_example", `TEXT NOT NULL DEFAULT ''`);
	addColumnIfMissing(database, "http_request_case", "body_example", `TEXT NOT NULL DEFAULT ''`);
	addColumnIfMissing(database, "http_loadtest_step", "post_ops_json", `TEXT NOT NULL DEFAULT '[]'`);
	addColumnIfMissing(database, "http_loadtest_step", "post_run_json", `TEXT NOT NULL DEFAULT '[]'`);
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
