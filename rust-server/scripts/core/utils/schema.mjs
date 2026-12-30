// Shared by the Rust workspace initializer and the JS compatibility harness.
export const schema = `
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
		DROP INDEX IF EXISTS idx_json_edit_name;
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
	`;
export const columns = [
    ["json_edit","large","TEXT"],
    ["json_edit","prefs","TEXT"],
    ["git_repo","remote_digest","TEXT"],
    ["git_https_account","test_url","TEXT NOT NULL DEFAULT ''"],
    ["git_https_account","verified","INTEGER NOT NULL DEFAULT 0"],
    ["mcp_key","token_enc","TEXT"],
    ["mind_map","kind","TEXT NOT NULL DEFAULT 'mind-map'"],
    ["mind_map","flow_json","TEXT"],
    ["mysql_conn","transport_json","TEXT NOT NULL DEFAULT '{}'"],
    ["mysql_conn","settings_json","TEXT NOT NULL DEFAULT '{}'"],
    ["mysql_conn","ssh_secret_enc","TEXT NOT NULL DEFAULT ''"],
    ["database_console","generation","INTEGER NOT NULL DEFAULT 1"],
    ["database_console","name","TEXT"],
    ["http_request","pre_ops_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request","post_ops_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request","assertions_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request","inherit_pre","INTEGER NOT NULL DEFAULT 1"],
    ["http_request","inherit_post","INTEGER NOT NULL DEFAULT 1"],
    ["http_collection","pre_ops_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_collection","post_ops_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_folder","pre_ops_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_folder","post_ops_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_folder","inherit_pre","INTEGER NOT NULL DEFAULT 1"],
    ["http_folder","inherit_post","INTEGER NOT NULL DEFAULT 1"],
    ["http_collection","headers_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_collection","swagger_source_url","TEXT"],
    ["http_collection","swagger_basic_username","TEXT"],
    ["http_collection","swagger_basic_password_enc","TEXT"],
    ["http_folder","headers_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_folder","skip_inherit_pre_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_folder","skip_inherit_post_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_folder","skip_inherit_headers_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request","skip_inherit_pre_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request","skip_inherit_post_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request","skip_inherit_headers_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_send_log","snapshot_json","TEXT"],
    ["http_send_log","request_id","TEXT"],
    ["http_send_log","case_id","TEXT"],
    ["http_send_log","response_enc","TEXT"],
    ["http_request","path_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request","form_items_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request_case","path_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request_case","form_items_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_request","body_example","TEXT NOT NULL DEFAULT ''"],
    ["http_request_case","body_example","TEXT NOT NULL DEFAULT ''"],
    ["http_loadtest_step","post_ops_json","TEXT NOT NULL DEFAULT '[]'"],
    ["http_loadtest_step","post_run_json","TEXT NOT NULL DEFAULT '[]'"],
];
