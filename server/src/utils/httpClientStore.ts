import {startHttpMock, stopHttpMock} from "./httpClientMock.js";
import {nextSnowflakeId} from "./snowflake.js";
import {vaultDecrypt, vaultEncrypt} from "./vaultCrypto.js";
import {getVaultDb, unixNow} from "./vaultDb.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";
import {
	HTTP_METHODS,
	type HttpAuth,
	type HttpAuthMode,
	type HttpBodyMode,
	type HttpCollection,
	type HttpCollectionVarPut,
	type HttpEnvironment,
	type HttpEnvVarPut,
	type HttpFolder,
	type HttpKvItem,
	type HttpMethod,
	type HttpRequest,
	type HttpRequestCreate,
	type HttpRequestPatch,
	type HttpVarPublic,
	type HttpVarRecord
} from "./httpClientTypes.js";

export {
	HTTP_METHODS,
	type HttpAuth,
	type HttpAuthMode,
	type HttpBodyMode,
	type HttpCollection,
	type HttpCollectionVarPut,
	type HttpEnvironment,
	type HttpEnvVarPut,
	type HttpFolder,
	type HttpKvItem,
	type HttpMethod,
	type HttpRequest,
	type HttpRequestCreate,
	type HttpRequestPatch,
	type HttpVarPublic,
	type HttpVarRecord
};

const NAME_MAX = 255;
const APP_STATE_ID = "default";
const BODY_MODES: HttpBodyMode[] = ["none", "json", "raw", "urlencoded", "multipart"];
const AUTH_MODES: HttpAuthMode[] = ["none", "bearer", "basic"];
const DEFAULT_TIMEOUT_MS = 30000;

type CollectionRow = {
	id: string;
	update_at: number;
	name: string;
	mock_enabled: number;
	mock_port: number;
};

type FolderRow = {
	id: string;
	collection_id: string;
	parent_id: string | null;
	name: string;
	sort_order: number;
	update_at: number;
};

type RequestRow = {
	id: string;
	collection_id: string;
	folder_id: string | null;
	name: string;
	method: string;
	url: string;
	query_json: string;
	headers_json: string;
	body_mode: string;
	body_text: string;
	auth_mode: string;
	auth_json: string;
	pre_script: string;
	post_script: string;
	description: string;
	example_status: number | null;
	example_headers: string | null;
	example_body: string | null;
	timeout_ms: number;
	update_at: number;
};

type EnvironmentRow = {
	id: string;
	name: string;
	cookie_auto: number;
	update_at: number;
};

type VarRow = {
	key: string;
	value: string;
	value_enc: string;
	is_secret: number;
};

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function normalizeName(name: string): string {
	const n = name.trim();
	if (!n) throw httpError(400, "名称不能为空");
	if (n.length > NAME_MAX) throw httpError(400, "名称过长");
	return n;
}

function parseJson<T>(raw: string | null, fallback: T): T {
	if (raw == null || raw === "") return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function assertMethod(method: string): HttpMethod {
	const upper = method.trim().toUpperCase();
	if (!(HTTP_METHODS as readonly string[]).includes(upper)) {
		throw httpError(400, "不支持的 HTTP 方法");
	}
	return upper as HttpMethod;
}

function assertBodyMode(mode: string): HttpBodyMode {
	if (!BODY_MODES.includes(mode as HttpBodyMode)) {
		throw httpError(400, "不支持的 body 类型");
	}
	return mode as HttpBodyMode;
}

function assertAuthMode(mode: string): HttpAuthMode {
	if (!AUTH_MODES.includes(mode as HttpAuthMode)) {
		throw httpError(400, "不支持的 auth 类型");
	}
	return mode as HttpAuthMode;
}

function collectionRowToPublic(row: CollectionRow): HttpCollection {
	return {
		id: row.id,
		name: row.name,
		mockEnabled: row.mock_enabled === 1,
		mockPort: row.mock_port,
		updateAt: row.update_at
	};
}

function folderRowToPublic(row: FolderRow): HttpFolder {
	return {
		id: row.id,
		collectionId: row.collection_id,
		parentId: row.parent_id,
		name: row.name,
		sortOrder: row.sort_order,
		updateAt: row.update_at
	};
}

function requestRowToPublic(row: RequestRow): HttpRequest {
	return {
		id: row.id,
		collectionId: row.collection_id,
		folderId: row.folder_id,
		name: row.name,
		method: row.method as HttpMethod,
		url: row.url,
		query: parseJson<HttpKvItem[]>(row.query_json, []),
		headers: parseJson<HttpKvItem[]>(row.headers_json, []),
		bodyMode: row.body_mode as HttpBodyMode,
		bodyText: row.body_text,
		authMode: row.auth_mode as HttpAuthMode,
		auth: parseJson<HttpAuth>(row.auth_json, {}),
		preScript: row.pre_script,
		postScript: row.post_script,
		description: row.description,
		exampleStatus: row.example_status,
		exampleHeaders: parseJson<Record<string, string> | null>(row.example_headers, null),
		exampleBody: row.example_body,
		timeoutMs: row.timeout_ms,
		updateAt: row.update_at
	};
}

function environmentRowToPublic(row: EnvironmentRow): HttpEnvironment {
	return {
		id: row.id,
		name: row.name,
		cookieAuto: row.cookie_auto === 1,
		updateAt: row.update_at
	};
}

function getCollectionRow(id: string): CollectionRow | null {
	return (
		(getVaultDb()
			.prepare(
				`SELECT id, update_at, name, mock_enabled, mock_port FROM http_collection WHERE id = ?`
			)
			.get(id) as CollectionRow | undefined) ?? null
	);
}

function requireCollectionRow(id: string): CollectionRow {
	const row = getCollectionRow(id);
	if (!row) throw httpError(404, "集合不存在");
	return row;
}

function getFolderRow(id: string): FolderRow | null {
	return (
		(getVaultDb()
			.prepare(
				`SELECT id, collection_id, parent_id, name, sort_order, update_at FROM http_folder WHERE id = ?`
			)
			.get(id) as FolderRow | undefined) ?? null
	);
}

function requireFolderRow(id: string): FolderRow {
	const row = getFolderRow(id);
	if (!row) throw httpError(404, "文件夹不存在");
	return row;
}

function requireFolderInCollection(id: string, collectionId: string): FolderRow {
	const row = requireFolderRow(id);
	if (row.collection_id !== collectionId) {
		throw httpError(400, "文件夹不属于该集合");
	}
	return row;
}

function getRequestRow(id: string): RequestRow | null {
	return (
		(getVaultDb().prepare(`SELECT * FROM http_request WHERE id = ?`).get(id) as
			| RequestRow
			| undefined) ?? null
	);
}

function requireRequestRow(id: string): RequestRow {
	const row = getRequestRow(id);
	if (!row) throw httpError(404, "请求不存在");
	return row;
}

function getEnvironmentRow(id: string): EnvironmentRow | null {
	return (
		(getVaultDb()
			.prepare(`SELECT id, name, cookie_auto, update_at FROM http_environment WHERE id = ?`)
			.get(id) as EnvironmentRow | undefined) ?? null
	);
}

function requireEnvironmentRow(id: string): EnvironmentRow {
	const row = getEnvironmentRow(id);
	if (!row) throw httpError(404, "环境不存在");
	return row;
}

function assertUniqueCollectionName(name: string, excludeId?: string): void {
	const row = excludeId
		? (getVaultDb()
				.prepare(`SELECT id FROM http_collection WHERE name = ? AND id != ?`)
				.get(name, excludeId) as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM http_collection WHERE name = ?`)
				.get(name) as {id: string} | undefined);
	if (row) throw httpError(400, "集合名称已存在");
}

function assertUniqueEnvironmentName(name: string, excludeId?: string): void {
	const row = excludeId
		? (getVaultDb()
				.prepare(`SELECT id FROM http_environment WHERE name = ? AND id != ?`)
				.get(name, excludeId) as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM http_environment WHERE name = ?`)
				.get(name) as {id: string} | undefined);
	if (row) throw httpError(400, "环境名称已存在");
}

function assertUniqueFolderName(
	collectionId: string,
	parentId: string | null,
	name: string,
	excludeId?: string
): void {
	const row =
		parentId == null
			? (getVaultDb()
					.prepare(
						`SELECT id FROM http_folder WHERE collection_id = ? AND parent_id IS NULL AND name = ? AND id != ?`
					)
					.get(collectionId, name, excludeId ?? "") as {id: string} | undefined)
			: (getVaultDb()
					.prepare(
						`SELECT id FROM http_folder WHERE collection_id = ? AND parent_id = ? AND name = ? AND id != ?`
					)
					.get(collectionId, parentId, name, excludeId ?? "") as {id: string} | undefined);
	if (row) throw httpError(400, "同级文件夹名称已存在");
}

function nextFolderSortOrder(collectionId: string, parentId: string | null): number {
	const row =
		parentId == null
			? (getVaultDb()
					.prepare(
						`SELECT MAX(sort_order) AS m FROM http_folder WHERE collection_id = ? AND parent_id IS NULL`
					)
					.get(collectionId) as {m: number | null})
			: (getVaultDb()
					.prepare(
						`SELECT MAX(sort_order) AS m FROM http_folder WHERE collection_id = ? AND parent_id = ?`
					)
					.get(collectionId, parentId) as {m: number | null});
	return row.m == null ? 0 : row.m + 1;
}

function collectDescendantFolderIds(folderId: string): string[] {
	const result: string[] = [];
	const queue = [folderId];
	while (queue.length > 0) {
		const current = queue.shift()!;
		const children = getVaultDb()
			.prepare(`SELECT id FROM http_folder WHERE parent_id = ?`)
			.all(current) as {id: string}[];
		for (const child of children) {
			result.push(child.id);
			queue.push(child.id);
		}
	}
	return result;
}

function stringifyExampleHeaders(headers: Record<string, string> | null | undefined): string | null {
	if (headers == null) return null;
	return JSON.stringify(headers);
}

export function createCollection(name: string): HttpCollection {
	const n = normalizeName(name);
	assertUniqueCollectionName(n);
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_collection (id, update_at, name, mock_enabled, mock_port) VALUES (?, ?, ?, 0, 18080)`
		)
		.run(id, now, n);
	return collectionRowToPublic(getCollectionRow(id)!);
}

export function listCollections(): HttpCollection[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT id, update_at, name, mock_enabled, mock_port FROM http_collection ORDER BY update_at DESC`
		)
		.all() as CollectionRow[];
	return rows.map(collectionRowToPublic);
}

export function renameCollection(id: string, name: string): HttpCollection {
	requireCollectionRow(id);
	const n = normalizeName(name);
	assertUniqueCollectionName(n, id);
	const now = unixNow();
	getVaultDb()
		.prepare(`UPDATE http_collection SET name = ?, update_at = ? WHERE id = ?`)
		.run(n, now, id);
	return collectionRowToPublic(getCollectionRow(id)!);
}

export async function setCollectionMock(
	collectionId: string,
	enabled: boolean,
	port?: number
): Promise<void> {
	const row = requireCollectionRow(collectionId);
	if (!enabled) {
		await stopHttpMock(collectionId);
		if (port !== undefined) {
			if (!Number.isInteger(port) || port < 1 || port > 65535) {
				throw httpError(400, "端口无效");
			}
			getVaultDb()
				.prepare(
					`UPDATE http_collection SET mock_enabled = 0, mock_port = ?, update_at = ? WHERE id = ?`
				)
				.run(port, unixNow(), collectionId);
		} else {
			getVaultDb()
				.prepare(`UPDATE http_collection SET mock_enabled = 0, update_at = ? WHERE id = ?`)
				.run(unixNow(), collectionId);
		}
		return;
	}
	const listenPort = port !== undefined ? port : row.mock_port;
	if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
		throw httpError(400, "端口无效");
	}
	await startHttpMock(collectionId, listenPort);
	getVaultDb()
		.prepare(
			`UPDATE http_collection SET mock_enabled = 1, mock_port = ?, update_at = ? WHERE id = ?`
		)
		.run(listenPort, unixNow(), collectionId);
}

function deleteCollectionRows(id: string): void {
	const db = getVaultDb();
	db.prepare(`DELETE FROM http_collection_var WHERE collection_id = ?`).run(id);
	db.prepare(`DELETE FROM http_request WHERE collection_id = ?`).run(id);
	db.prepare(`DELETE FROM http_folder WHERE collection_id = ?`).run(id);
	db.prepare(`DELETE FROM http_collection WHERE id = ?`).run(id);
}

export async function deleteCollection(id: string): Promise<void> {
	requireCollectionRow(id);
	await stopHttpMock(id);
	deleteCollectionRows(id);
}

/** Sync row wipe for import transactions. Caller must stop mock first if needed. */
export function deleteCollectionData(id: string): void {
	requireCollectionRow(id);
	deleteCollectionRows(id);
}

export function createFolder(input: {
	collectionId: string;
	parentId: string | null;
	name: string;
}): HttpFolder {
	requireCollectionRow(input.collectionId);
	const name = normalizeName(input.name);
	if (input.parentId != null) requireFolderInCollection(input.parentId, input.collectionId);
	assertUniqueFolderName(input.collectionId, input.parentId, name);
	const id = nextSnowflakeId();
	const now = unixNow();
	const sortOrder = nextFolderSortOrder(input.collectionId, input.parentId);
	getVaultDb()
		.prepare(
			`INSERT INTO http_folder (id, collection_id, parent_id, name, sort_order, update_at) VALUES (?, ?, ?, ?, ?, ?)`
		)
		.run(id, input.collectionId, input.parentId, name, sortOrder, now);
	return folderRowToPublic(getFolderRow(id)!);
}

export function listFolders(collectionId: string): HttpFolder[] {
	requireCollectionRow(collectionId);
	const rows = getVaultDb()
		.prepare(
			`SELECT id, collection_id, parent_id, name, sort_order, update_at FROM http_folder WHERE collection_id = ? ORDER BY sort_order, name`
		)
		.all(collectionId) as FolderRow[];
	return rows.map(folderRowToPublic);
}

export function deleteFolder(id: string): void {
	requireFolderRow(id);
	const descendantIds = collectDescendantFolderIds(id);
	const allFolderIds = [id, ...descendantIds];
	const db = getVaultDb();
	const placeholders = allFolderIds.map(() => "?").join(", ");
	db.prepare(`DELETE FROM http_request WHERE folder_id IN (${placeholders})`).run(...allFolderIds);
	db.prepare(`DELETE FROM http_folder WHERE id IN (${placeholders})`).run(...allFolderIds);
}

export function createRequest(input: HttpRequestCreate): HttpRequest {
	requireCollectionRow(input.collectionId);
	const name = normalizeName(input.name);
	if (input.folderId != null) requireFolderInCollection(input.folderId, input.collectionId);
	const method = assertMethod(input.method);
	const bodyMode = assertBodyMode(input.bodyMode ?? "none");
	const authMode = assertAuthMode(input.authMode ?? "none");
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_request (
				id, collection_id, folder_id, name, method, url,
				query_json, headers_json, body_mode, body_text, auth_mode, auth_json,
				pre_script, post_script, description, example_status, example_headers, example_body,
				timeout_ms, update_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			input.collectionId,
			input.folderId,
			name,
			method,
			input.url ?? "",
			JSON.stringify(input.query ?? []),
			JSON.stringify(input.headers ?? []),
			bodyMode,
			input.bodyText ?? "",
			authMode,
			JSON.stringify(input.auth ?? {}),
			input.preScript ?? "",
			input.postScript ?? "",
			input.description ?? "",
			input.exampleStatus ?? null,
			stringifyExampleHeaders(input.exampleHeaders ?? null),
			input.exampleBody ?? null,
			input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			now
		);
	return requestRowToPublic(getRequestRow(id)!);
}

export function getRequest(id: string): HttpRequest {
	return requestRowToPublic(requireRequestRow(id));
}

export function updateRequest(id: string, patch: HttpRequestPatch): HttpRequest {
	const existing = requireRequestRow(id);
	const nextName = patch.name !== undefined ? normalizeName(patch.name) : existing.name;
	const nextFolderId = patch.folderId !== undefined ? patch.folderId : existing.folder_id;
	if (patch.folderId !== undefined && patch.folderId != null) {
		requireFolderInCollection(patch.folderId, existing.collection_id);
	}
	const nextMethod = patch.method !== undefined ? assertMethod(patch.method) : existing.method;
	const nextUrl = patch.url !== undefined ? patch.url : existing.url;
	const nextQuery = patch.query !== undefined ? JSON.stringify(patch.query) : existing.query_json;
	const nextHeaders =
		patch.headers !== undefined ? JSON.stringify(patch.headers) : existing.headers_json;
	const nextBodyMode =
		patch.bodyMode !== undefined ? assertBodyMode(patch.bodyMode) : existing.body_mode;
	const nextBodyText = patch.bodyText !== undefined ? patch.bodyText : existing.body_text;
	const nextAuthMode =
		patch.authMode !== undefined ? assertAuthMode(patch.authMode) : existing.auth_mode;
	const nextAuth = patch.auth !== undefined ? JSON.stringify(patch.auth) : existing.auth_json;
	const nextPre = patch.preScript !== undefined ? patch.preScript : existing.pre_script;
	const nextPost = patch.postScript !== undefined ? patch.postScript : existing.post_script;
	const nextDesc = patch.description !== undefined ? patch.description : existing.description;
	const nextExampleStatus =
		patch.exampleStatus !== undefined ? patch.exampleStatus : existing.example_status;
	const nextExampleHeaders =
		patch.exampleHeaders !== undefined
			? stringifyExampleHeaders(patch.exampleHeaders)
			: existing.example_headers;
	const nextExampleBody =
		patch.exampleBody !== undefined ? patch.exampleBody : existing.example_body;
	const nextTimeout =
		patch.timeoutMs !== undefined ? patch.timeoutMs : existing.timeout_ms;
	const now = unixNow();
	getVaultDb()
		.prepare(
			`UPDATE http_request SET
				name = ?, folder_id = ?, method = ?, url = ?,
				query_json = ?, headers_json = ?, body_mode = ?, body_text = ?,
				auth_mode = ?, auth_json = ?, pre_script = ?, post_script = ?,
				description = ?, example_status = ?, example_headers = ?, example_body = ?,
				timeout_ms = ?, update_at = ?
			 WHERE id = ?`
		)
		.run(
			nextName,
			nextFolderId,
			nextMethod,
			nextUrl,
			nextQuery,
			nextHeaders,
			nextBodyMode,
			nextBodyText,
			nextAuthMode,
			nextAuth,
			nextPre,
			nextPost,
			nextDesc,
			nextExampleStatus,
			nextExampleHeaders,
			nextExampleBody,
			nextTimeout,
			now,
			id
		);
	return requestRowToPublic(getRequestRow(id)!);
}

export function deleteRequest(id: string): void {
	requireRequestRow(id);
	getVaultDb().prepare(`DELETE FROM http_request WHERE id = ?`).run(id);
}

export function createEnvironment(name: string): HttpEnvironment {
	const n = normalizeName(name);
	assertUniqueEnvironmentName(n);
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_environment (id, name, cookie_auto, update_at) VALUES (?, ?, 1, ?)`
		)
		.run(id, n, now);
	return environmentRowToPublic(getEnvironmentRow(id)!);
}

export function listEnvironments(): HttpEnvironment[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT id, name, cookie_auto, update_at FROM http_environment ORDER BY update_at DESC`
		)
		.all() as EnvironmentRow[];
	return rows.map(environmentRowToPublic);
}

export function setActiveEnvironment(id: string | null): void {
	if (id != null && id !== "") {
		requireEnvironmentRow(id);
	}
	const environmentId = id || null;
	getVaultDb()
		.prepare(
			`INSERT INTO http_app_state (id, environment_id) VALUES (?, ?)
			 ON CONFLICT(id) DO UPDATE SET environment_id = excluded.environment_id`
		)
		.run(APP_STATE_ID, environmentId);
}

export function getActiveEnvironmentId(): string | null {
	const row = getVaultDb()
		.prepare(`SELECT environment_id FROM http_app_state WHERE id = ?`)
		.get(APP_STATE_ID) as {environment_id: string | null} | undefined;
	const id = row?.environment_id ?? null;
	if (!id) return null;
	if (!getEnvironmentRow(id)) {
		getVaultDb()
			.prepare(`UPDATE http_app_state SET environment_id = NULL WHERE id = ?`)
			.run(APP_STATE_ID);
		return null;
	}
	return id;
}

export function deleteEnvironment(id: string): void {
	requireEnvironmentRow(id);
	const db = getVaultDb();
	db.prepare(`DELETE FROM http_env_var WHERE environment_id = ?`).run(id);
	db.prepare(`DELETE FROM http_cookie WHERE environment_id = ?`).run(id);
	const active = getVaultDb()
		.prepare(`SELECT environment_id FROM http_app_state WHERE id = ?`)
		.get(APP_STATE_ID) as {environment_id: string | null} | undefined;
	if (active?.environment_id === id) {
		db.prepare(`UPDATE http_app_state SET environment_id = NULL WHERE id = ?`).run(APP_STATE_ID);
	}
	db.prepare(`DELETE FROM http_environment WHERE id = ?`).run(id);
}

function normalizeVarKey(key: string): string {
	const k = key.trim();
	if (!k) throw httpError(400, "变量名不能为空");
	if (k.length > NAME_MAX) throw httpError(400, "变量名过长");
	return k;
}

function encodeVarStorage(value: string, isSecret: boolean): {value: string; valueEnc: string} {
	if (isSecret) {
		requireVaultUnlocked();
		return {value: "", valueEnc: vaultEncrypt(value, resolveActiveKeyMaterial())};
	}
	return {value, valueEnc: ""};
}

function varRowToRecord(row: VarRow): HttpVarRecord {
	return {
		key: row.key,
		value: row.value,
		valueEnc: row.value_enc,
		isSecret: row.is_secret === 1
	};
}

function varRowToPublic(row: VarRow): HttpVarPublic {
	const isSecret = row.is_secret === 1;
	const hasValue = isSecret ? row.value_enc.length > 0 : row.value.length > 0;
	if (isSecret) {
		return {key: row.key, isSecret: true, hasValue};
	}
	return {key: row.key, isSecret: false, hasValue, value: row.value};
}

export function putEnvVar(input: HttpEnvVarPut): void {
	requireEnvironmentRow(input.environmentId);
	const key = normalizeVarKey(input.key);
	if (input.isSecret && input.value === "") {
		const existing = getVaultDb()
			.prepare(`SELECT value_enc FROM http_env_var WHERE environment_id = ? AND key = ?`)
			.get(input.environmentId, key) as {value_enc: string} | undefined;
		if (existing) {
			getVaultDb()
				.prepare(
					`UPDATE http_env_var SET is_secret = 1, update_at = ? WHERE environment_id = ? AND key = ?`
				)
				.run(unixNow(), input.environmentId, key);
			return;
		}
	}
	const stored = encodeVarStorage(input.value, input.isSecret);
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_env_var (id, environment_id, key, value, value_enc, is_secret, update_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(environment_id, key) DO UPDATE SET
				value = excluded.value,
				value_enc = excluded.value_enc,
				is_secret = excluded.is_secret,
				update_at = excluded.update_at`
		)
		.run(
			nextSnowflakeId(),
			input.environmentId,
			key,
			stored.value,
			stored.valueEnc,
			input.isSecret ? 1 : 0,
			now
		);
}

export function putCollectionVar(input: HttpCollectionVarPut): void {
	requireCollectionRow(input.collectionId);
	const key = normalizeVarKey(input.key);
	if (input.isSecret && input.value === "") {
		const existing = getVaultDb()
			.prepare(`SELECT value_enc FROM http_collection_var WHERE collection_id = ? AND key = ?`)
			.get(input.collectionId, key) as {value_enc: string} | undefined;
		if (existing) {
			getVaultDb()
				.prepare(
					`UPDATE http_collection_var SET is_secret = 1, update_at = ? WHERE collection_id = ? AND key = ?`
				)
				.run(unixNow(), input.collectionId, key);
			return;
		}
	}
	const stored = encodeVarStorage(input.value, input.isSecret);
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_collection_var (id, collection_id, key, value, value_enc, is_secret, update_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(collection_id, key) DO UPDATE SET
				value = excluded.value,
				value_enc = excluded.value_enc,
				is_secret = excluded.is_secret,
				update_at = excluded.update_at`
		)
		.run(
			nextSnowflakeId(),
			input.collectionId,
			key,
			stored.value,
			stored.valueEnc,
			input.isSecret ? 1 : 0,
			now
		);
}

export function listEnvVars(environmentId: string): HttpVarPublic[] {
	requireEnvironmentRow(environmentId);
	const rows = getVaultDb()
		.prepare(
			`SELECT key, value, value_enc, is_secret FROM http_env_var WHERE environment_id = ? ORDER BY key`
		)
		.all(environmentId) as VarRow[];
	return rows.map(varRowToPublic);
}

export function listCollectionVars(collectionId: string): HttpVarPublic[] {
	requireCollectionRow(collectionId);
	const rows = getVaultDb()
		.prepare(
			`SELECT key, value, value_enc, is_secret FROM http_collection_var WHERE collection_id = ? ORDER BY key`
		)
		.all(collectionId) as VarRow[];
	return rows.map(varRowToPublic);
}

export function readEnvVarRecords(environmentId: string): HttpVarRecord[] {
	requireEnvironmentRow(environmentId);
	const rows = getVaultDb()
		.prepare(
			`SELECT key, value, value_enc, is_secret FROM http_env_var WHERE environment_id = ?`
		)
		.all(environmentId) as VarRow[];
	return rows.map(varRowToRecord);
}

export function readCollectionVarRecords(collectionId: string): HttpVarRecord[] {
	requireCollectionRow(collectionId);
	const rows = getVaultDb()
		.prepare(
			`SELECT key, value, value_enc, is_secret FROM http_collection_var WHERE collection_id = ?`
		)
		.all(collectionId) as VarRow[];
	return rows.map(varRowToRecord);
}

export function deleteEnvVar(environmentId: string, key: string): void {
	requireEnvironmentRow(environmentId);
	const k = normalizeVarKey(key);
	getVaultDb()
		.prepare(`DELETE FROM http_env_var WHERE environment_id = ? AND key = ?`)
		.run(environmentId, k);
}

export function deleteCollectionVar(collectionId: string, key: string): void {
	requireCollectionRow(collectionId);
	const k = normalizeVarKey(key);
	getVaultDb()
		.prepare(`DELETE FROM http_collection_var WHERE collection_id = ? AND key = ?`)
		.run(collectionId, k);
}

export function setEnvironmentCookieAuto(id: string, cookieAuto: boolean): HttpEnvironment {
	requireEnvironmentRow(id);
	getVaultDb()
		.prepare(`UPDATE http_environment SET cookie_auto = ?, update_at = ? WHERE id = ?`)
		.run(cookieAuto ? 1 : 0, unixNow(), id);
	return environmentRowToPublic(getEnvironmentRow(id)!);
}

type HttpVarEncRow = {id: string; value_enc: string};

export function reencryptAllHttpVars(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const reencrypt = database.transaction(() => {
		const now = unixNow();
		for (const table of ["http_env_var", "http_collection_var"] as const) {
			const rows = database
				.prepare(`SELECT id, value_enc FROM ${table} ORDER BY id`)
				.all() as HttpVarEncRow[];
			const update = database.prepare(
				`UPDATE ${table} SET value_enc = ?, update_at = ? WHERE id = ?`
			);
			for (const row of rows) {
				const nextEnc = row.value_enc
					? vaultEncrypt(vaultDecrypt(row.value_enc, fromKey), toKey)
					: "";
				update.run(nextEnc, now, row.id);
			}
		}
	});
	reencrypt();
}

export function clearHttpVarSecrets(): void {
	const db = getVaultDb();
	db.prepare(`UPDATE http_env_var SET value_enc = ''`).run();
	db.prepare(`UPDATE http_collection_var SET value_enc = ''`).run();
}

const SEND_LOG_CAP = 100;

type SendLogRow = {
	id: string;
	method: string;
	url: string;
	status: number | null;
	duration_ms: number | null;
	created_at: number;
};

export type HttpSendLog = {
	id: string;
	method: string;
	url: string;
	status: number | null;
	durationMs: number | null;
	createdAt: number;
};

export function appendSendLog(input: {
	method: string;
	url: string;
	status: number;
	durationMs: number;
}): void {
	const db = getVaultDb();
	db.prepare(
		`INSERT INTO http_send_log (id, method, url, status, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)`
	).run(nextSnowflakeId(), input.method, input.url, input.status, input.durationMs, unixNow());
	db.prepare(
		`DELETE FROM http_send_log WHERE id IN (
			SELECT id FROM http_send_log ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?
		)`
	).run(SEND_LOG_CAP);
}

export function listSendLogs(): HttpSendLog[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT id, method, url, status, duration_ms, created_at FROM http_send_log ORDER BY created_at DESC, id DESC`
		)
		.all() as SendLogRow[];
	return rows.map((row) => ({
		id: row.id,
		method: row.method,
		url: row.url,
		status: row.status,
		durationMs: row.duration_ms,
		createdAt: row.created_at
	}));
}
