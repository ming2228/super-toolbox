import {z} from "zod";
import {readStoredHttpAuth, storedAuthJson} from "./httpClientAuth.js";
import {vaultDecrypt, vaultEncrypt} from "./vaultCrypto.js";
import {getVaultDb} from "./vaultDb.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";

const text = z.string();
const id = text.min(1);
const number = z.int();
const flag = number.min(0).max(1);
function json(check: (value: unknown) => boolean) {
	return text.refine(raw => {
		try {
			return check(JSON.parse(raw));
		} catch {
			return false;
		}
	});
}
const jsonList = json(Array.isArray);
const jsonObject = json(value => !!value && typeof value === "object" && !Array.isArray(value));
// Report payloads are opaque JSON and older versions can store objects or null.
const reportJson = json(() => true);
const auth = z.strictObject({
	scheme: text.optional(), token: text.optional(), username: text.optional(), password: text.optional(),
});
const ops = {pre_ops_json: jsonList, post_ops_json: jsonList, headers_json: jsonList};
const inherit = {
	inherit_pre: flag, inherit_post: flag, skip_inherit_pre_json: jsonList,
	skip_inherit_post_json: jsonList, skip_inherit_headers_json: jsonList,
};
const request = {
	...ops, name: text, method: id, url: text, path_json: jsonList, query_json: jsonList,
	form_items_json: jsonList, body_mode: text, body_text: text, auth_mode: text,
	auth_json: json(value => auth.safeParse(value).success), timeout_ms: number, assertions_json: jsonList,
};
const scripts = {pre_script: text, post_script: text, body_example: text};
const base = {id, update_at: number};
const variable = {...base, key: id, value: text};

// This plaintext schema is used only inside the encrypted share envelope. SQL
// identifiers come exclusively from these shapes, never from an incoming file.
const tables = {
	http_collection: z.strictObject({
		...base, ...ops, name: id, mock_enabled: flag, mock_port: number,
		swagger_source_url: text.nullable(), swagger_basic_username: text.nullable(), swagger_basic_password: text.nullable(),
	}),
	http_folder: z.strictObject({
		...base, ...ops, ...inherit, collection_id: id, parent_id: id.nullable(), name: id, sort_order: number,
	}),
	http_request: z.strictObject({
		...base, ...request, ...scripts, ...inherit, collection_id: id, folder_id: id.nullable(), description: text,
		example_status: number.nullable(), example_headers: text.nullable(), example_body: text.nullable(),
	}),
	http_request_case: z.strictObject({...base, ...request, ...scripts, request_id: id, sort_order: number}),
	http_environment: z.strictObject({...base, name: id, cookie_auto: flag}),
	http_env_var: z.strictObject({...variable, environment_id: id, is_secret: flag}),
	http_env_var_default: z.strictObject(variable),
	http_collection_var: z.strictObject({...variable, collection_id: id, is_secret: flag}),
	http_app_state: z.strictObject({id: z.literal("default"), environment_id: id.nullable()}),
	http_cookie: z.strictObject({id, environment_id: id, name: text, value: text, domain: text, path: text, expires_at: number.nullable()}),
	http_send_log: z.strictObject({
		id, method: text, url: text, status: number.nullable(), duration_ms: number.nullable(), created_at: number,
		snapshot_json: z.union([jsonObject, z.literal("null")]).nullable(), request_id: id.nullable(), case_id: id.nullable(), response: jsonObject.nullable(),
	}),
	http_loop_config: z.strictObject({
		id: z.literal(1), request_id: id, case_id: id.nullable(), config_version: z.literal(1), config: jsonObject, update_at: number,
	}),
	http_loadtest: z.strictObject({
		...base, name: id, sort_order: number, vu_target: number, ramp_seconds: number,
		duration_seconds: number.nullable(), max_requests: number.nullable(),
	}),
	http_loadtest_step: z.strictObject({
		id, ...request, loadtest_id: id, sort_order: number, kind: z.enum(["ref", "manual"]),
		request_id: id.nullable(), case_id: id.nullable(), pre_run_json: jsonList, post_run_json: jsonList,
	}),
	http_loadtest_report: z.strictObject({
		id, loadtest_id: id, created_at: number, finished_at: number, status: text, environment_name: text.nullable(),
		config_snapshot_json: reportJson, summary_json: reportJson, series_json: reportJson, samples_json: reportJson,
	}),
};

type Table = keyof typeof tables;
type Row = Record<string, string | number | null>;
type Snapshot = {[K in Table]: z.infer<typeof tables[K]>[]};
export type HttpClientBackup = {version: 1; tables: Snapshot};
const names = Object.keys(tables) as Table[];
const secrets = new Set(["swagger_basic_password", "response", "config"]);

function columns(table: Table): string[] {
	const fields = Object.keys(tables[table].shape).map(key => secrets.has(key) ? key + "_enc" : key);
	if ("key" in tables[table].shape) fields.push("value_enc");
	return fields;
}

function invalid(): never {
	throw Object.assign(new Error("HTTP 客户端备份为空、格式错误或关联数据不完整"), {statusCode: 400});
}

function unique(keys: string[]): void {
	if (new Set(keys).size !== keys.length) invalid();
}

function validate(backup: HttpClientBackup): Snapshot {
	if (backup?.version !== 1 || !backup.tables || Object.keys(backup).length !== 2 ||
		Object.keys(backup.tables).length !== names.length) invalid();
	const data = backup.tables;
	let populated = false;
	for (const table of names) {
		const rows = data[table];
		if (!Array.isArray(rows)) invalid();
		const ids = new Set<string | number>();
		for (const row of rows) {
			if (!tables[table].safeParse(row).success || ids.has(row.id)) invalid();
			ids.add(row.id);
		}
		if (table !== "http_app_state" && rows.length) populated = true;
	}
	if (!populated) invalid();
	unique(data.http_collection.map(row => row.name));
	unique(data.http_environment.map(row => row.name));
	unique(data.http_env_var_default.map(row => row.key));
	unique(data.http_env_var.map(row => JSON.stringify([row.environment_id, row.key])));
	unique(data.http_collection_var.map(row => JSON.stringify([row.collection_id, row.key])));
	const collections = new Set(data.http_collection.map(row => row.id));
	const folders = new Map(data.http_folder.map(row => [row.id, row]));
	const requests = new Set(data.http_request.map(row => row.id));
	const environments = new Set(data.http_environment.map(row => row.id));
	const tests = new Set(data.http_loadtest.map(row => row.id));
	const visited = new Set<string>();
	for (const row of data.http_folder) {
		if (!collections.has(row.collection_id)) invalid();
		const path = new Set<string>();
		let current = row;
		while (current.parent_id && !visited.has(current.id)) {
			if (path.has(current.id)) invalid();
			path.add(current.id);
			const parent = folders.get(current.parent_id);
			if (!parent || parent.collection_id !== row.collection_id) invalid();
			current = parent;
		}
		for (const folder of path) visited.add(folder);
	}
	for (const row of data.http_request) {
		if (!collections.has(row.collection_id) || (row.folder_id && folders.get(row.folder_id)?.collection_id !== row.collection_id)) invalid();
	}
	for (const row of data.http_request_case) if (!requests.has(row.request_id)) invalid();
	for (const row of data.http_collection_var) if (!collections.has(row.collection_id)) invalid();
	for (const rows of [data.http_env_var, data.http_cookie, data.http_app_state]) {
		for (const row of rows) if (row.environment_id && !environments.has(row.environment_id)) invalid();
	}
	// History, saved loops and load-test steps can outlive their source request.
	for (const rows of [data.http_loadtest_step, data.http_loadtest_report]) {
		for (const row of rows) if (!tests.has(row.loadtest_id)) invalid();
	}
	return data;
}

export function hasHttpData(): boolean {
	const db = getVaultDb();
	return names.some(table => table !== "http_app_state" && !!db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get());
}

export function httpBackupSummary(backup: HttpClientBackup): string {
	const data = validate(backup);
	const variables = data.http_env_var.length + data.http_env_var_default.length + data.http_collection_var.length;
	return [
		`${data.http_collection.length} 个集合`, `${data.http_request.length} 个请求`, `${data.http_request_case.length} 个用例`,
		`${data.http_environment.length} 个环境`, `${variables} 个变量`, `${data.http_cookie.length} 个 Cookie`,
		`${data.http_send_log.length} 条历史`, `${data.http_loop_config.length} 个循环配置`,
		`${data.http_loadtest.length} 个压测`, `${data.http_loadtest_report.length} 份报告`,
	].join("，");
}

// The legacy CLI opens the original database read-only, so it cannot run
// schema upgrades. Project defaults only for known additions to older tables.
function readRows(table: Table): Row[] {
	const db = getVaultDb();
	let fields = columns(table);
	if (db.readonly) {
		const info = db.pragma("table_info(" + table + ")") as {name: string}[];
		if (!info.length) return [];
		const available = new Set(info.map(col => col.name));
		fields = fields.map(field => {
			if (available.has(field)) return field;
			if (table === "http_send_log" && ["snapshot_json","request_id","case_id","response_enc"].includes(field)
				|| table === "http_collection" && field.startsWith("swagger_")) return "NULL AS " + field;
			if (field === "body_example" || field === "value_enc") return "'' AS " + field;
			if (field === "inherit_pre" || field === "inherit_post") return "1 AS " + field;
			if (["post_ops_json","pre_ops_json","headers_json","assertions_json","post_run_json","path_json","form_items_json"].includes(field)
				|| field.startsWith("skip_inherit_")) return "'[]' AS " + field;
			throw new Error("旧版数据库缺少必需字段 " + table + "." + field);
		});
	}
	return db.prepare("SELECT " + fields.join(", ") + " FROM " + table + " ORDER BY id").all() as Row[];
}

export function exportHttpBackup(): HttpClientBackup | undefined {
	requireVaultUnlocked();
	const db = getVaultDb();
	return db.transaction(() => {
		if (!db.readonly && !hasHttpData()) return undefined;
		const key = resolveActiveKeyMaterial();
		const snapshot = {} as Record<Table, Row[]>;
		for (const table of names) {
			const rows = readRows(table);
			for (const row of rows) {
				if ("value_enc" in row) {
					if (row.value_enc) row.value = vaultDecrypt(String(row.value_enc), key);
					delete row.value_enc;
				}
				for (const field of secrets) {
					const column = field + "_enc";
					if (!(column in row)) continue;
					row[field] = row[column] ? vaultDecrypt(String(row[column]), key) : row[column];
					delete row[column];
				}
				if ("auth_json" in row) {
					const raw = String(row.auth_json);
					JSON.parse(raw); // readStoredHttpAuth otherwise silently drops malformed credentials.
					row.auth_json = JSON.stringify(readStoredHttpAuth(raw));
				}
			}
			snapshot[table] = rows;
		}
		if (!names.some(table => table !== "http_app_state" && snapshot[table].length)) return undefined;
		const backup: HttpClientBackup = {version: 1, tables: snapshot as Snapshot};
		validate(backup);
		return backup;
	})();
}

/** Caller authorizes replacement and owns the transaction for all selected categories. */
export function restoreHttpBackup(backup: HttpClientBackup): void {
	const data = validate(backup);
	requireVaultUnlocked();
	const key = resolveActiveKeyMaterial();
	const db = getVaultDb();
	if (!db.inTransaction) throw new Error("HTTP 客户端恢复需要事务");
	for (const table of [...names].reverse()) db.prepare(`DELETE FROM ${table}`).run();
	for (const table of names) {
		const fields = columns(table);
		const insert = db.prepare(`INSERT INTO ${table} (${fields.join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`);
		for (const row of data[table] as Row[]) {
			insert.run(...fields.map(column => {
				if (column === "mock_enabled") return 0;
				if (column === "auth_json") return storedAuthJson(JSON.parse(String(row.auth_json)));
				if (column === "value" && fields.includes("value_enc")) return "";
				if (column.endsWith("_enc")) {
					const value = row[column.slice(0, -4)];
					return value === null ? null : vaultEncrypt(String(value), key);
				}
				return row[column];
			}));
		}
	}
}
