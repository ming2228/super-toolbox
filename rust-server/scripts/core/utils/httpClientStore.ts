import {startHttpMock, stopHttpMock} from "../../storage/native.js";
import {clearStoredAuthJson, readStoredHttpAuth, reencryptStoredAuthJson, storedAuthJson} from "./httpClientAuth.js";
import type {HttpSendResult} from "./httpClientTypes.js";
import {nextSnowflakeId} from "./snowflake.js";
import {vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {getVaultDb, unixNow} from "./vaultDb.js";
import {getVaultStatus, requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";
import {
	HTTP_METHODS,
	type HttpAuth,
	type HttpAuthMode,
	type HttpBodyMode,
	type HttpCollection,
	type HttpCollectionPatch,
	type HttpCollectionVarPut,
	type HttpEnvironment,
	type HttpEnvVarMatrix,
	type HttpEnvVarMatrixRowPut,
	type HttpEnvVarPut,
	type HttpFolder,
	type HttpFolderPatch,
	type HttpKvItem,
	type HttpFormItem,
	type HttpMethod,
	type HttpRequest,
	type HttpRequestCase,
	type HttpRequestCaseCreate,
	type HttpRequestCasePatch,
	type HttpRequestCaseSummary,
	type HttpRequestCreate,
	type HttpRequestPatch,
	type HttpRequestSummary,
	type HttpAssertion,
	type HttpOp,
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
	type HttpEnvVarMatrix,
	type HttpEnvVarMatrixRowPut,
	type HttpEnvVarPut,
	type HttpFolder,
	type HttpKvItem,
	type HttpFormItem,
	type HttpMethod,
	type HttpRequest,
	type HttpRequestCase,
	type HttpRequestCaseCreate,
	type HttpRequestCasePatch,
	type HttpRequestCaseSummary,
	type HttpRequestCreate,
	type HttpRequestPatch,
	type HttpRequestSummary,
	type HttpAssertion,
	type HttpOp,
	type HttpVarPublic,
	type HttpVarRecord
};

const NAME_MAX = 255;
const APP_STATE_ID = "default";
const BODY_MODES: HttpBodyMode[] = ["none", "json", "raw", "urlencoded", "multipart"];
const AUTH_MODES: HttpAuthMode[] = ["none", "bearer", "basic", "custom"];
const DEFAULT_TIMEOUT_MS = 30000;
const COLLECTION_COLUMNS =
	"id, update_at, name, mock_enabled, mock_port, pre_ops_json, post_ops_json, headers_json, swagger_source_url, swagger_basic_username, swagger_basic_password_enc";

type CollectionRow = {
	id: string;
	update_at: number;
	name: string;
	mock_enabled: number;
	mock_port: number;
	pre_ops_json: string;
	post_ops_json: string;
	headers_json: string;
	swagger_source_url: string | null;
	swagger_basic_username: string | null;
	swagger_basic_password_enc: string | null;
};

type FolderRow = {
	id: string;
	collection_id: string;
	parent_id: string | null;
	name: string;
	sort_order: number;
	update_at: number;
	pre_ops_json: string;
	post_ops_json: string;
	headers_json: string;
	skip_inherit_pre_json: string;
	skip_inherit_post_json: string;
	skip_inherit_headers_json: string;
	inherit_pre: number;
	inherit_post: number;
};

type RequestRow = {
	id: string;
	collection_id: string;
	folder_id: string | null;
	name: string;
	method: string;
	url: string;
	path_json: string;
	query_json: string;
	headers_json: string;
	form_items_json: string;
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
	body_example: string;
	timeout_ms: number;
	pre_ops_json: string;
	post_ops_json: string;
	assertions_json: string;
	skip_inherit_pre_json: string;
	skip_inherit_post_json: string;
	skip_inherit_headers_json: string;
	inherit_pre: number;
	inherit_post: number;
	update_at: number;
};

type CaseRow = {
	id: string;
	request_id: string;
	name: string;
	sort_order: number;
	method: string;
	url: string;
	path_json: string;
	query_json: string;
	headers_json: string;
	form_items_json: string;
	body_mode: string;
	body_text: string;
	auth_mode: string;
	auth_json: string;
	timeout_ms: number;
	pre_ops_json: string;
	post_ops_json: string;
	assertions_json: string;
	pre_script: string;
	post_script: string;
	body_example: string;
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

function parseIdList(raw: string | null | undefined): string[] {
	if (raw == null || raw === "") return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? (parsed as string[]) : [];
	} catch {
		return [];
	}
}

export {parseIdList};

function assertSkipList(value: unknown): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw httpError(400, "跳过列表格式无效");
	}
	return value as string[];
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
	const swagger = row.swagger_source_url?.trim() ?? "";
	const username = row.swagger_basic_username?.trim() ?? "";
	const passwordEnc = row.swagger_basic_password_enc ?? "";
	return {
		id: row.id,
		name: row.name,
		mockEnabled: row.mock_enabled === 1,
		mockPort: row.mock_port,
		updateAt: row.update_at,
		preOps: parseJson<HttpOp[]>(row.pre_ops_json ?? "[]", []),
		postOps: parseJson<HttpOp[]>(row.post_ops_json ?? "[]", []),
		headers: parseJson<HttpKvItem[]>(row.headers_json ?? "[]", []),
		swaggerSourceUrl: swagger || null,
		swaggerBasicUsername: username || null,
		swaggerBasicPassword:
			username || passwordEnc ? decryptStoredVar({value: "", valueEnc: passwordEnc}) : null
	};
}

function folderRowToPublic(row: FolderRow): HttpFolder {
	return {
		id: row.id,
		collectionId: row.collection_id,
		parentId: row.parent_id,
		name: row.name,
		sortOrder: row.sort_order,
		updateAt: row.update_at,
		preOps: parseJson<HttpOp[]>(row.pre_ops_json ?? "[]", []),
		postOps: parseJson<HttpOp[]>(row.post_ops_json ?? "[]", []),
		headers: parseJson<HttpKvItem[]>(row.headers_json ?? "[]", []),
		skipInheritPre: parseIdList(row.skip_inherit_pre_json),
		skipInheritPost: parseIdList(row.skip_inherit_post_json),
		skipInheritHeaders: parseIdList(row.skip_inherit_headers_json)
	};
}

function scriptsFromOps(ops: HttpOp[]): string {
	return ops
		.filter((op): op is Extract<HttpOp, {type: "script"}> => op.type === "script")
		.map((op) => op.code)
		.join("\n\n");
}

function hydrateOps(raw: string | null | undefined, script: string): HttpOp[] {
	const parsed = parseJson<HttpOp[]>(raw ?? "[]", []);
	if (parsed.length) return parsed;
	if (script.trim()) return [{type: "script", code: script}];
	return [];
}

function hydrateAssertions(raw: string | null | undefined): HttpAssertion[] {
	return parseJson<HttpAssertion[]>(raw ?? "[]", []);
}

function hydrateFormItems(raw: string | null | undefined): HttpFormItem[] {
	const parsed = parseJson<Partial<HttpFormItem>[]>(raw ?? "[]", []);
	return parsed.map((item) => ({
		id: item.id && String(item.id).trim() ? String(item.id) : nextSnowflakeId(),
		key: item.key ?? "",
		value: item.value ?? "",
		enabled: item.enabled,
		kind: item.kind === "file" ? "file" : "text"
	}));
}

function serializeFormItems(items: HttpFormItem[]): string {
	return JSON.stringify(
		items.map((item) => ({
			...item,
			value: item.kind === "file" ? "" : item.value
		}))
	);
}

function requestRowToPublic(row: RequestRow): HttpRequest {
	return {
		id: row.id,
		collectionId: row.collection_id,
		folderId: row.folder_id,
		name: row.name,
		method: row.method as HttpMethod,
		url: row.url,
		path: parseJson<HttpKvItem[]>(row.path_json, []),
		query: parseJson<HttpKvItem[]>(row.query_json, []),
		headers: parseJson<HttpKvItem[]>(row.headers_json, []),
		formItems: hydrateFormItems(row.form_items_json),
		bodyMode: row.body_mode as HttpBodyMode,
		bodyText: row.body_text,
		authMode: row.auth_mode as HttpAuthMode,
		auth: readStoredHttpAuth(row.auth_json),
		preScript: row.pre_script,
		postScript: row.post_script,
		description: row.description,
		exampleStatus: row.example_status,
		exampleHeaders: parseJson<Record<string, string> | null>(row.example_headers, null),
		exampleBody: row.example_body,
		bodyExample: row.body_example ?? "",
		timeoutMs: row.timeout_ms,
		updateAt: row.update_at,
		preOps: hydrateOps(row.pre_ops_json, row.pre_script),
		postOps: hydrateOps(row.post_ops_json, row.post_script),
		assertions: hydrateAssertions(row.assertions_json),
		skipInheritPre: parseIdList(row.skip_inherit_pre_json),
		skipInheritPost: parseIdList(row.skip_inherit_post_json),
		skipInheritHeaders: parseIdList(row.skip_inherit_headers_json)
	};
}

function caseRowToPublic(row: CaseRow): HttpRequestCase {
	return {
		id: row.id,
		requestId: row.request_id,
		name: row.name,
		sortOrder: row.sort_order,
		method: row.method as HttpMethod,
		url: row.url,
		path: parseJson<HttpKvItem[]>(row.path_json, []),
		query: parseJson<HttpKvItem[]>(row.query_json, []),
		headers: parseJson<HttpKvItem[]>(row.headers_json, []),
		formItems: hydrateFormItems(row.form_items_json),
		bodyMode: row.body_mode as HttpBodyMode,
		bodyText: row.body_text,
		authMode: row.auth_mode as HttpAuthMode,
		auth: readStoredHttpAuth(row.auth_json),
		timeoutMs: row.timeout_ms,
		preOps: hydrateOps(row.pre_ops_json, row.pre_script),
		postOps: hydrateOps(row.post_ops_json, row.post_script),
		assertions: hydrateAssertions(row.assertions_json),
		preScript: row.pre_script,
		postScript: row.post_script,
		bodyExample: row.body_example ?? "",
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
				`SELECT ${COLLECTION_COLUMNS} FROM http_collection WHERE id = ?`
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
				`SELECT id, collection_id, parent_id, name, sort_order, update_at, pre_ops_json, post_ops_json, headers_json, skip_inherit_pre_json, skip_inherit_post_json, skip_inherit_headers_json, inherit_pre, inherit_post FROM http_folder WHERE id = ?`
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

function getCaseRow(id: string): CaseRow | null {
	return (
		(getVaultDb().prepare(`SELECT * FROM http_request_case WHERE id = ?`).get(id) as
			| CaseRow
			| undefined) ?? null
	);
}

function requireCaseRow(id: string): CaseRow {
	const row = getCaseRow(id);
	if (!row) throw httpError(404, "用例不存在");
	return row;
}

function nextCaseSortOrder(requestId: string): number {
	const row = getVaultDb()
		.prepare(`SELECT MAX(sort_order) AS m FROM http_request_case WHERE request_id = ?`)
		.get(requestId) as {m: number | null};
	return row.m == null ? 0 : row.m + 1;
}

function countCases(requestId: string): number {
	const row = getVaultDb()
		.prepare(`SELECT COUNT(*) AS n FROM http_request_case WHERE request_id = ?`)
		.get(requestId) as {n: number};
	return row.n;
}

function deleteCasesForRequestIds(requestIds: string[]): void {
	if (requestIds.length === 0) return;
	const placeholders = requestIds.map(() => "?").join(", ");
	getVaultDb()
		.prepare(`DELETE FROM http_request_case WHERE request_id IN (${placeholders})`)
		.run(...requestIds);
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
			`SELECT ${COLLECTION_COLUMNS} FROM http_collection ORDER BY update_at DESC`
		)
		.all() as CollectionRow[];
	return rows.map(collectionRowToPublic);
}

export function getCollection(id: string): HttpCollection {
	return collectionRowToPublic(requireCollectionRow(id));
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
	db.prepare(
		`DELETE FROM http_request_case WHERE request_id IN (SELECT id FROM http_request WHERE collection_id = ?)`
	).run(id);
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

export function clearCollectionTree(id: string): void {
	requireCollectionRow(id);
	const db = getVaultDb();
	db.prepare(
		`DELETE FROM http_request_case WHERE request_id IN (SELECT id FROM http_request WHERE collection_id = ?)`
	).run(id);
	db.prepare(`DELETE FROM http_request WHERE collection_id = ?`).run(id);
	db.prepare(`DELETE FROM http_folder WHERE collection_id = ?`).run(id);
}

export function setCollectionSwaggerSourceUrl(id: string, url: string | null): void {
	requireCollectionRow(id);
	getVaultDb()
		.prepare(`UPDATE http_collection SET swagger_source_url = ?, update_at = ? WHERE id = ?`)
		.run(url, unixNow(), id);
}

export function setCollectionSwaggerBasicAuth(id: string, username: string | null, password: string | null): void {
	requireCollectionRow(id);
	const user = (username ?? "").trim();
	const pass = password ?? "";
	const enc = user ? encodeVarStorage(pass).valueEnc : "";
	getVaultDb()
		.prepare(
			`UPDATE http_collection SET swagger_basic_username = ?, swagger_basic_password_enc = ?, update_at = ? WHERE id = ?`
		)
		.run(user || null, enc, unixNow(), id);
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
			`INSERT INTO http_folder (id, collection_id, parent_id, name, sort_order, update_at, pre_ops_json, post_ops_json, inherit_pre, inherit_post) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', 1, 1)`
		)
		.run(id, input.collectionId, input.parentId, name, sortOrder, now);
	return folderRowToPublic(getFolderRow(id)!);
}

export function listFolders(collectionId: string): HttpFolder[] {
	requireCollectionRow(collectionId);
	const rows = getVaultDb()
		.prepare(
			`SELECT id, collection_id, parent_id, name, sort_order, update_at, pre_ops_json, post_ops_json, headers_json, skip_inherit_pre_json, skip_inherit_post_json, skip_inherit_headers_json, inherit_pre, inherit_post FROM http_folder WHERE collection_id = ? ORDER BY sort_order, name`
		)
		.all(collectionId) as FolderRow[];
	return rows.map(folderRowToPublic);
}

export function getFolder(id: string): HttpFolder {
	return folderRowToPublic(requireFolderRow(id));
}

export function updateCollection(id: string, patch: HttpCollectionPatch): HttpCollection {
	const existing = requireCollectionRow(id);
	if (patch.name !== undefined) renameCollection(id, patch.name);
	const nextPre =
		patch.preOps !== undefined ? JSON.stringify(patch.preOps) : (existing.pre_ops_json ?? "[]");
	const nextPost =
		patch.postOps !== undefined ? JSON.stringify(patch.postOps) : (existing.post_ops_json ?? "[]");
	const nextHeaders =
		patch.headers !== undefined ? JSON.stringify(patch.headers) : (existing.headers_json ?? "[]");
	if (patch.preOps !== undefined || patch.postOps !== undefined || patch.headers !== undefined) {
		getVaultDb()
			.prepare(
				`UPDATE http_collection SET pre_ops_json = ?, post_ops_json = ?, headers_json = ?, update_at = ? WHERE id = ?`
			)
			.run(nextPre, nextPost, nextHeaders, unixNow(), id);
	}
	return collectionRowToPublic(getCollectionRow(id)!);
}

export function updateFolder(id: string, patch: HttpFolderPatch): HttpFolder {
	const existing = requireFolderRow(id);
	const nextPre = patch.preOps !== undefined ? JSON.stringify(patch.preOps) : existing.pre_ops_json;
	const nextPost =
		patch.postOps !== undefined ? JSON.stringify(patch.postOps) : existing.post_ops_json;
	const nextHeaders =
		patch.headers !== undefined ? JSON.stringify(patch.headers) : (existing.headers_json ?? "[]");
	const nextSkipPre =
		patch.skipInheritPre !== undefined
			? JSON.stringify(assertSkipList(patch.skipInheritPre))
			: (existing.skip_inherit_pre_json ?? "[]");
	const nextSkipPost =
		patch.skipInheritPost !== undefined
			? JSON.stringify(assertSkipList(patch.skipInheritPost))
			: (existing.skip_inherit_post_json ?? "[]");
	const nextSkipHeaders =
		patch.skipInheritHeaders !== undefined
			? JSON.stringify(assertSkipList(patch.skipInheritHeaders))
			: (existing.skip_inherit_headers_json ?? "[]");
	getVaultDb()
		.prepare(
			`UPDATE http_folder SET pre_ops_json = ?, post_ops_json = ?, headers_json = ?, skip_inherit_pre_json = ?, skip_inherit_post_json = ?, skip_inherit_headers_json = ?, update_at = ? WHERE id = ?`
		)
		.run(
			nextPre,
			nextPost,
			nextHeaders,
			nextSkipPre,
			nextSkipPost,
			nextSkipHeaders,
			unixNow(),
			id
		);
	return folderRowToPublic(getFolderRow(id)!);
}

export function listRequestSummaries(collectionId: string): HttpRequestSummary[] {
	requireCollectionRow(collectionId);
	const rows = getVaultDb()
		.prepare(
			`SELECT id, name, method, folder_id, url FROM http_request WHERE collection_id = ? ORDER BY name`
		)
		.all(collectionId) as {
		id: string;
		name: string;
		method: string;
		folder_id: string | null;
		url: string;
	}[];
	const caseRows = getVaultDb()
		.prepare(
			`SELECT c.id, c.request_id, c.name FROM http_request_case c
			 JOIN http_request r ON r.id = c.request_id
			 WHERE r.collection_id = ?
			 ORDER BY c.sort_order, c.name`
		)
		.all(collectionId) as {id: string; request_id: string; name: string}[];
	const casesByRequest = new Map<string, HttpRequestCaseSummary[]>();
	for (const row of caseRows) {
		const list = casesByRequest.get(row.request_id) ?? [];
		list.push({id: row.id, name: row.name});
		casesByRequest.set(row.request_id, list);
	}
	return rows.map((row) => ({
		id: row.id,
		name: row.name,
		method: row.method,
		folderId: row.folder_id,
		url: row.url,
		cases: casesByRequest.get(row.id) ?? []
	}));
}

export function deleteFolder(id: string): void {
	requireFolderRow(id);
	const descendantIds = collectDescendantFolderIds(id);
	const allFolderIds = [id, ...descendantIds];
	const db = getVaultDb();
	const placeholders = allFolderIds.map(() => "?").join(", ");
	const requestIds = (
		db
			.prepare(`SELECT id FROM http_request WHERE folder_id IN (${placeholders})`)
			.all(...allFolderIds) as {id: string}[]
	).map((r) => r.id);
	deleteCasesForRequestIds(requestIds);
	db.prepare(`DELETE FROM http_request WHERE folder_id IN (${placeholders})`).run(...allFolderIds);
	db.prepare(`DELETE FROM http_folder WHERE id IN (${placeholders})`).run(...allFolderIds);
}

export function createRequest(input: HttpRequestCreate & {skipDefaultCase?: boolean}): HttpRequest {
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
				path_json, query_json, headers_json, form_items_json, body_mode, body_text, auth_mode, auth_json,
				pre_script, post_script, description, example_status, example_headers, example_body, body_example,
				timeout_ms, pre_ops_json, post_ops_json, assertions_json, inherit_pre, inherit_post, update_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			input.collectionId,
			input.folderId,
			name,
			method,
			input.url ?? "",
			JSON.stringify(input.path ?? []),
			JSON.stringify(input.query ?? []),
			JSON.stringify(input.headers ?? []),
			serializeFormItems(input.formItems ?? []),
			bodyMode,
			input.bodyText ?? "",
			authMode,
			storedAuthJson(input.auth ?? {}),
			input.preScript ?? "",
			input.postScript ?? "",
			input.description ?? "",
			input.exampleStatus ?? null,
			stringifyExampleHeaders(input.exampleHeaders ?? null),
			input.exampleBody ?? null,
			input.bodyExample ?? "",
			input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			JSON.stringify(input.preOps ?? []),
			JSON.stringify(input.postOps ?? []),
			JSON.stringify(input.assertions ?? []),
			1,
			1,
			now
		);
	if (!input.skipDefaultCase) insertDefaultCase(id);
	return requestRowToPublic(getRequestRow(id)!);
}

function insertDefaultCase(requestId: string): void {
	const req = requireRequestRow(requestId);
	insertCaseRow({
		requestId,
		name: "默认用例",
		method: req.method,
		url: req.url,
		pathJson: req.path_json ?? "[]",
		queryJson: req.query_json,
		headersJson: req.headers_json,
		formItemsJson: req.form_items_json ?? "[]",
		bodyMode: req.body_mode,
		bodyText: req.body_text,
		authMode: req.auth_mode,
		authJson: req.auth_json,
		timeoutMs: req.timeout_ms,
		preOpsJson: "[]",
		postOpsJson: "[]",
		assertionsJson: "[]",
		preScript: "",
		postScript: "",
		bodyExample: req.body_example ?? ""
	});
}

function insertCaseRow(input: {
	requestId: string;
	name: string;
	method: string;
	url: string;
	pathJson: string;
	queryJson: string;
	headersJson: string;
	formItemsJson: string;
	bodyMode: string;
	bodyText: string;
	authMode: string;
	authJson: string;
	timeoutMs: number;
	preOpsJson: string;
	postOpsJson: string;
	assertionsJson: string;
	preScript: string;
	postScript: string;
	bodyExample?: string;
}): string {
	const id = nextSnowflakeId();
	const now = unixNow();
	const sortOrder = nextCaseSortOrder(input.requestId);
	getVaultDb()
		.prepare(
			`INSERT INTO http_request_case (
				id, request_id, name, sort_order, method, url,
				path_json, query_json, headers_json, form_items_json, body_mode, body_text, auth_mode, auth_json,
				timeout_ms, pre_ops_json, post_ops_json, assertions_json,
				pre_script, post_script, body_example, update_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			input.requestId,
			input.name,
			sortOrder,
			input.method,
			input.url,
			input.pathJson,
			input.queryJson,
			input.headersJson,
			input.formItemsJson,
			input.bodyMode,
			input.bodyText,
			input.authMode,
			storedAuthJson(parseJson<HttpAuth>(input.authJson, {})),
			input.timeoutMs,
			input.preOpsJson,
			input.postOpsJson,
			input.assertionsJson,
			input.preScript,
			input.postScript,
			input.bodyExample ?? "",
			now
		);
	return id;
}

export function createRequestCase(input: HttpRequestCaseCreate): HttpRequestCase {
	const req = requireRequestRow(input.requestId);
	const name = normalizeName(input.name);
	const id = insertCaseRow({
		requestId: input.requestId,
		name,
		method: input.method ? assertMethod(input.method) : req.method,
		url: input.url !== undefined ? input.url : req.url,
		pathJson: JSON.stringify(input.path ?? parseJson(req.path_json, [])),
		queryJson: JSON.stringify(input.query ?? parseJson(req.query_json, [])),
		headersJson: JSON.stringify(input.headers ?? parseJson(req.headers_json, [])),
		formItemsJson: serializeFormItems(
			input.formItems ?? hydrateFormItems(req.form_items_json)
		),
		bodyMode: input.bodyMode ? assertBodyMode(input.bodyMode) : req.body_mode,
		bodyText: input.bodyText !== undefined ? input.bodyText : req.body_text,
		authMode: input.authMode ? assertAuthMode(input.authMode) : req.auth_mode,
		authJson: JSON.stringify(input.auth ?? parseJson(req.auth_json, {})),
		timeoutMs: input.timeoutMs ?? req.timeout_ms,
		preOpsJson: JSON.stringify(input.preOps ?? []),
		postOpsJson: JSON.stringify(input.postOps ?? []),
		assertionsJson: JSON.stringify(input.assertions ?? []),
		preScript: input.preScript ?? "",
		postScript: input.postScript ?? "",
		bodyExample: input.bodyExample !== undefined ? input.bodyExample : (req.body_example ?? "")
	});
	return caseRowToPublic(getCaseRow(id)!);
}

export function getRequestCase(id: string): HttpRequestCase {
	return caseRowToPublic(requireCaseRow(id));
}

export function updateRequestCase(id: string, patch: HttpRequestCasePatch): HttpRequestCase {
	const existing = requireCaseRow(id);
	const nextName = patch.name !== undefined ? normalizeName(patch.name) : existing.name;
	const nextMethod = existing.method;
	const nextUrl = existing.url;
	const nextPath = patch.path !== undefined ? JSON.stringify(patch.path) : existing.path_json;
	const nextQuery = patch.query !== undefined ? JSON.stringify(patch.query) : existing.query_json;
	const nextHeaders =
		patch.headers !== undefined ? JSON.stringify(patch.headers) : existing.headers_json;
	const nextFormItems =
		patch.formItems !== undefined
			? serializeFormItems(patch.formItems)
			: existing.form_items_json;
	const nextBodyMode =
		patch.bodyMode !== undefined ? assertBodyMode(patch.bodyMode) : existing.body_mode;
	const nextBodyText = patch.bodyText !== undefined ? patch.bodyText : existing.body_text;
	const nextAuthMode =
		patch.authMode !== undefined ? assertAuthMode(patch.authMode) : existing.auth_mode;
	const nextAuth = storedAuthJson(patch.auth ?? parseJson<HttpAuth>(existing.auth_json, {}));
	const nextTimeout = patch.timeoutMs !== undefined ? patch.timeoutMs : existing.timeout_ms;
	const nextPreOps =
		patch.preOps !== undefined ? JSON.stringify(patch.preOps) : existing.pre_ops_json;
	const nextPostOps =
		patch.postOps !== undefined ? JSON.stringify(patch.postOps) : existing.post_ops_json;
	const nextAsserts =
		patch.assertions !== undefined ? JSON.stringify(patch.assertions) : existing.assertions_json;
	const nextPre =
		patch.preScript !== undefined
			? patch.preScript
			: patch.preOps !== undefined
				? scriptsFromOps(patch.preOps)
				: existing.pre_script;
	const nextPost =
		patch.postScript !== undefined
			? patch.postScript
			: patch.postOps !== undefined
				? scriptsFromOps(patch.postOps)
				: existing.post_script;
	const nextBodyExample =
		patch.bodyExample !== undefined ? patch.bodyExample : (existing.body_example ?? "");
	getVaultDb()
		.prepare(
			`UPDATE http_request_case SET
				name = ?, method = ?, url = ?, path_json = ?, query_json = ?, headers_json = ?, form_items_json = ?,
				body_mode = ?, body_text = ?, auth_mode = ?, auth_json = ?, timeout_ms = ?,
				pre_ops_json = ?, post_ops_json = ?, assertions_json = ?,
				pre_script = ?, post_script = ?, body_example = ?, update_at = ?
			 WHERE id = ?`
		)
		.run(
			nextName,
			nextMethod,
			nextUrl,
			nextPath,
			nextQuery,
			nextHeaders,
			nextFormItems,
			nextBodyMode,
			nextBodyText,
			nextAuthMode,
			nextAuth,
			nextTimeout,
			nextPreOps,
			nextPostOps,
			nextAsserts,
			nextPre,
			nextPost,
			nextBodyExample,
			unixNow(),
			id
		);
	return caseRowToPublic(getCaseRow(id)!);
}

export function deleteRequestCase(id: string): void {
	requireCaseRow(id);
	getVaultDb().prepare(`DELETE FROM http_request_case WHERE id = ?`).run(id);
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
	const nextPath = patch.path !== undefined ? JSON.stringify(patch.path) : existing.path_json;
	const nextQuery = patch.query !== undefined ? JSON.stringify(patch.query) : existing.query_json;
	const nextHeaders =
		patch.headers !== undefined ? JSON.stringify(patch.headers) : existing.headers_json;
	const nextFormItems =
		patch.formItems !== undefined
			? serializeFormItems(patch.formItems)
			: existing.form_items_json;
	const nextBodyMode =
		patch.bodyMode !== undefined ? assertBodyMode(patch.bodyMode) : existing.body_mode;
	const nextBodyText = patch.bodyText !== undefined ? patch.bodyText : existing.body_text;
	const nextAuthMode =
		patch.authMode !== undefined ? assertAuthMode(patch.authMode) : existing.auth_mode;
	const nextAuth = storedAuthJson(patch.auth ?? parseJson<HttpAuth>(existing.auth_json, {}));
	const nextPre =
		patch.preScript !== undefined
			? patch.preScript
			: patch.preOps !== undefined
				? scriptsFromOps(patch.preOps)
				: existing.pre_script;
	const nextPost =
		patch.postScript !== undefined
			? patch.postScript
			: patch.postOps !== undefined
				? scriptsFromOps(patch.postOps)
				: existing.post_script;
	const nextDesc = patch.description !== undefined ? patch.description : existing.description;
	const nextExampleStatus =
		patch.exampleStatus !== undefined ? patch.exampleStatus : existing.example_status;
	const nextExampleHeaders =
		patch.exampleHeaders !== undefined
			? stringifyExampleHeaders(patch.exampleHeaders)
			: existing.example_headers;
	const nextExampleBody =
		patch.exampleBody !== undefined ? patch.exampleBody : existing.example_body;
	const nextBodyExample =
		patch.bodyExample !== undefined ? patch.bodyExample : (existing.body_example ?? "");
	const nextTimeout =
		patch.timeoutMs !== undefined ? patch.timeoutMs : existing.timeout_ms;
	const nextPreOps =
		patch.preOps !== undefined ? JSON.stringify(patch.preOps) : existing.pre_ops_json;
	const nextPostOps =
		patch.postOps !== undefined ? JSON.stringify(patch.postOps) : existing.post_ops_json;
	const nextAsserts =
		patch.assertions !== undefined ? JSON.stringify(patch.assertions) : existing.assertions_json;
	const nextSkipPre =
		patch.skipInheritPre !== undefined
			? JSON.stringify(assertSkipList(patch.skipInheritPre))
			: (existing.skip_inherit_pre_json ?? "[]");
	const nextSkipPost =
		patch.skipInheritPost !== undefined
			? JSON.stringify(assertSkipList(patch.skipInheritPost))
			: (existing.skip_inherit_post_json ?? "[]");
	const nextSkipHeaders =
		patch.skipInheritHeaders !== undefined
			? JSON.stringify(assertSkipList(patch.skipInheritHeaders))
			: (existing.skip_inherit_headers_json ?? "[]");
	const now = unixNow();
	getVaultDb()
		.prepare(
			`UPDATE http_request SET
				name = ?, folder_id = ?, method = ?, url = ?,
				path_json = ?, query_json = ?, headers_json = ?, form_items_json = ?, body_mode = ?, body_text = ?,
				auth_mode = ?, auth_json = ?, pre_script = ?, post_script = ?,
				description = ?, example_status = ?, example_headers = ?, example_body = ?, body_example = ?,
				timeout_ms = ?, pre_ops_json = ?, post_ops_json = ?, assertions_json = ?,
				skip_inherit_pre_json = ?, skip_inherit_post_json = ?, skip_inherit_headers_json = ?,
				update_at = ?
			 WHERE id = ?`
		)
		.run(
			nextName,
			nextFolderId,
			nextMethod,
			nextUrl,
			nextPath,
			nextQuery,
			nextHeaders,
			nextFormItems,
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
			nextBodyExample,
			nextTimeout,
			nextPreOps,
			nextPostOps,
			nextAsserts,
			nextSkipPre,
			nextSkipPost,
			nextSkipHeaders,
			now,
			id
		);
	getVaultDb()
		.prepare(`UPDATE http_request_case SET method = ?, url = ?, update_at = ? WHERE request_id = ?`)
		.run(nextMethod, nextUrl, now, id);
	return requestRowToPublic(getRequestRow(id)!);
}

export function deleteRequest(id: string): void {
	requireRequestRow(id);
	deleteCasesForRequestIds([id]);
	getVaultDb().prepare(`DELETE FROM http_request WHERE id = ?`).run(id);
}

export function createEnvironment(
	name: string,
	vars?: {key: string; value: string}[]
): HttpEnvironment {
	const n = normalizeName(name);
	assertUniqueEnvironmentName(n);
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_environment (id, name, cookie_auto, update_at) VALUES (?, ?, 1, ?)`
		)
		.run(id, n, now);
	const initial = new Map<string, string>();
	for (const item of vars ?? []) {
		const key = String(item.key ?? "").trim();
		if (!key) continue;
		initial.set(normalizeVarKey(key), item.value ?? "");
	}
	const keys = new Set([...listEnvVarKeys(), ...initial.keys()]);
	for (const key of keys) {
		writeEnvVarRow(id, key, initial.get(key) ?? "");
		if (initial.has(key)) ensureKeyOnOtherEnvironments(id, key);
	}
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

function encodeVarStorage(value: string): {value: string; valueEnc: string} {
	requireVaultUnlocked();
	return {value: "", valueEnc: vaultEncrypt(value, resolveActiveKeyMaterial())};
}

export function decryptStoredVar(row: {value: string; valueEnc: string}): string {
	if (row.valueEnc) {
		requireVaultUnlocked();
		return vaultDecrypt(row.valueEnc, resolveActiveKeyMaterial());
	}
	return row.value;
}

function varRowToRecord(row: VarRow): HttpVarRecord {
	return {
		key: row.key,
		value: row.value,
		valueEnc: row.value_enc,
		isSecret: true
	};
}

function varRowToPublic(row: VarRow): HttpVarPublic {
	const value = decryptStoredVar({value: row.value, valueEnc: row.value_enc});
	return {key: row.key, isSecret: true, hasValue: value.length > 0, value};
}

function writeEnvVarRow(environmentId: string, key: string, value: string): void {
	const stored = encodeVarStorage(value);
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_env_var (id, environment_id, key, value, value_enc, is_secret, update_at)
			 VALUES (?, ?, ?, ?, ?, 1, ?)
			 ON CONFLICT(environment_id, key) DO UPDATE SET
				value = excluded.value,
				value_enc = excluded.value_enc,
				is_secret = 1,
				update_at = excluded.update_at`
		)
		.run(nextSnowflakeId(), environmentId, key, stored.value, stored.valueEnc, now);
}

function writeEnvVarDefault(key: string, value: string): void {
	const stored = encodeVarStorage(value);
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_env_var_default (id, key, value, value_enc, update_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET
				value = excluded.value,
				value_enc = excluded.value_enc,
				update_at = excluded.update_at`
		)
		.run(nextSnowflakeId(), key, stored.value, stored.valueEnc, now);
}

export function readEnvVarDefaults(): Record<string, string> {
	const rows = getVaultDb()
		.prepare(`SELECT key, value, value_enc FROM http_env_var_default`)
		.all() as {key: string; value: string; value_enc: string}[];
	const out: Record<string, string> = {};
	for (const row of rows) {
		out[row.key] = decryptStoredVar({value: row.value, valueEnc: row.value_enc});
	}
	return out;
}

function envHasVar(environmentId: string, key: string): boolean {
	const row = getVaultDb()
		.prepare(`SELECT 1 AS ok FROM http_env_var WHERE environment_id = ? AND key = ?`)
		.get(environmentId, key) as {ok: number} | undefined;
	return Boolean(row);
}

function ensureKeyOnOtherEnvironments(exceptId: string, key: string): void {
	for (const env of listEnvironments()) {
		if (env.id === exceptId) continue;
		if (!envHasVar(env.id, key)) writeEnvVarRow(env.id, key, "");
	}
}

export function listEnvVarKeys(): string[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT key FROM http_env_var
			 UNION
			 SELECT key FROM http_env_var_default
			 ORDER BY key`
		)
		.all() as {key: string}[];
	return rows.map((r) => r.key);
}

export function syncEnvVarSchema(): void {
	const keys = listEnvVarKeys();
	for (const env of listEnvironments()) {
		for (const key of keys) {
			if (!envHasVar(env.id, key)) writeEnvVarRow(env.id, key, "");
		}
	}
}

export function listEnvVarMatrix(): HttpEnvVarMatrix {
	syncEnvVarSchema();
	const keys = listEnvVarKeys();
	const defaults = readEnvVarDefaults();
	return {
		keys,
		defaults,
		environments: listEnvironments().map((e) => {
			const map = Object.fromEntries(listEnvVars(e.id).map((v) => [v.key, v.value ?? ""]));
			const values: Record<string, string> = {};
			for (const k of keys) values[k] = map[k] ?? "";
			return {id: e.id, name: e.name, values};
		})
	};
}

export function replaceEnvVarMatrix(rows: HttpEnvVarMatrixRowPut[]): HttpEnvVarMatrix {
	const seen = new Set<string>();
	const normalized: {key: string; defaultValue: string; values: Record<string, string>}[] = [];
	for (const row of rows) {
		const key = normalizeVarKey(row.key);
		if (seen.has(key)) throw httpError(400, `变量名重复：${key}`);
		seen.add(key);
		normalized.push({key, defaultValue: row.defaultValue ?? "", values: row.values ?? {}});
	}
	const oldKeys = listEnvVarKeys();
	for (const key of oldKeys) {
		if (!seen.has(key)) {
			getVaultDb().prepare(`DELETE FROM http_env_var WHERE key = ?`).run(key);
			getVaultDb().prepare(`DELETE FROM http_env_var_default WHERE key = ?`).run(key);
		}
	}
	const envs = listEnvironments();
	for (const row of normalized) {
		writeEnvVarDefault(row.key, row.defaultValue);
		for (const env of envs) {
			writeEnvVarRow(env.id, row.key, row.values[env.id] ?? "");
		}
	}
	return listEnvVarMatrix();
}

export function putEnvVar(input: HttpEnvVarPut): void {
	requireEnvironmentRow(input.environmentId);
	const key = normalizeVarKey(input.key);
	writeEnvVarRow(input.environmentId, key, input.value);
	ensureKeyOnOtherEnvironments(input.environmentId, key);
}

export function putCollectionVar(input: HttpCollectionVarPut): void {
	requireCollectionRow(input.collectionId);
	const key = normalizeVarKey(input.key);
	const stored = encodeVarStorage(input.value);
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_collection_var (id, collection_id, key, value, value_enc, is_secret, update_at)
			 VALUES (?, ?, ?, ?, ?, 1, ?)
			 ON CONFLICT(collection_id, key) DO UPDATE SET
				value = excluded.value,
				value_enc = excluded.value_enc,
				is_secret = 1,
				update_at = excluded.update_at`
		)
		.run(nextSnowflakeId(), input.collectionId, key, stored.value, stored.valueEnc, now);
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
	getVaultDb().prepare(`DELETE FROM http_env_var WHERE key = ?`).run(k);
	getVaultDb().prepare(`DELETE FROM http_env_var_default WHERE key = ?`).run(k);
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

type HttpVarEncRow = {id: string; value: string; value_enc: string};

export function reencryptHttpClientSecrets(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const reencrypt = database.transaction(() => {
		const now = unixNow();
		for (const table of ["http_env_var", "http_env_var_default", "http_collection_var"] as const) {
			const rows = database
				.prepare(`SELECT id, value, value_enc FROM ${table} ORDER BY id`)
				.all() as HttpVarEncRow[];
			const update = database.prepare(
				`UPDATE ${table} SET value = '', value_enc = ?, update_at = ? WHERE id = ?`
			);
			for (const row of rows) {
				const nextEnc = row.value_enc
					? vaultEncrypt(vaultDecrypt(row.value_enc, fromKey), toKey)
					: row.value
						? vaultEncrypt(row.value, toKey)
						: "";
				update.run(nextEnc, now, row.id);
			}
		}
		const swaggerRows = database
			.prepare(
				`SELECT id, swagger_basic_password_enc FROM http_collection WHERE swagger_basic_password_enc IS NOT NULL AND swagger_basic_password_enc != '' ORDER BY id`
			)
			.all() as {id: string; swagger_basic_password_enc: string}[];
		const updateSwagger = database.prepare(
			`UPDATE http_collection SET swagger_basic_password_enc = ?, update_at = ? WHERE id = ?`
		);
		for (const row of swaggerRows) {
			updateSwagger.run(
				vaultEncrypt(vaultDecrypt(row.swagger_basic_password_enc, fromKey), toKey),
				now,
				row.id
			);
		}
		transformStoredAuth((raw) => reencryptStoredAuthJson(raw, fromKey, toKey));
		const responses = database.prepare("SELECT id FROM http_send_log WHERE response_enc IS NOT NULL").all() as {id: string}[];
		const getResponse = database.prepare("SELECT response_enc FROM http_send_log WHERE id = ?");
		const updateResponse = database.prepare("UPDATE http_send_log SET response_enc = ? WHERE id = ?");
		for (const {id} of responses) {
			const row = getResponse.get(id) as {response_enc: string};
			updateResponse.run(vaultEncrypt(vaultDecrypt(row.response_enc, fromKey), toKey), id);
		}
	});
	reencrypt();
}

export function clearHttpClientSecrets(): void {
	const db = getVaultDb();
	db.prepare(`UPDATE http_env_var SET value = '', value_enc = ''`).run();
	db.prepare(`UPDATE http_env_var_default SET value = '', value_enc = ''`).run();
	db.prepare(`UPDATE http_collection_var SET value = '', value_enc = ''`).run();
	db.prepare(`UPDATE http_collection SET swagger_basic_password_enc = ''`).run();
	transformStoredAuth(clearStoredAuthJson);
	db.prepare("UPDATE http_send_log SET response_enc = NULL WHERE response_enc IS NOT NULL").run();
}

function transformStoredAuth(transform: (raw: string) => string): void {
	const db = getVaultDb();
	for (const table of ["http_request", "http_request_case", "http_loadtest_step"] as const) {
		const rows = db.prepare(`SELECT id, auth_json FROM ${table}`).all() as {id: string; auth_json: string}[];
		const update = db.prepare(`UPDATE ${table} SET auth_json = ? WHERE id = ?`);
		for (const row of rows) {
			const next = transform(row.auth_json);
			if (next !== row.auth_json) update.run(next, row.id);
		}
	}
}

const SEND_LOG_CAP = 100;
const SEND_LOG_RESPONSE_TEXT_CAP = 1024 * 1024;

export type HttpSendSnapshot = {
	collectionId: string;
	method: string;
	url: string;
	headers: Record<string, string>;
	body: string;
	bodyMode: HttpBodyMode;
	authMode?: HttpAuthMode;
	auth?: HttpAuth;
};

type SendLogRow = {
	id: string;
	method: string;
	url: string;
	status: number | null;
	duration_ms: number | null;
	created_at: number;
	snapshot_json: string | null;
};

export type HttpSendLog = {
	id: string;
	method: string;
	url: string;
	status: number | null;
	durationMs: number | null;
	createdAt: number;
	snapshot: HttpSendSnapshot | null;
};

function serializeSendResponse(response: HttpSendResult): string {
	let remaining = SEND_LOG_RESPONSE_TEXT_CAP;
	let truncated = response.truncated;
	const {body, truncated: _truncated, ...details} = response;
	// Allocate the text budget to the main body before the supporting details.
	return JSON.stringify({body, ...details, get truncated() { return truncated; }}, (_key, value: unknown) => {
		if (Array.isArray(value) && value.length > 1000) {
			truncated = true;
			return value.slice(0, 1000);
		}
		if (typeof value !== "string") return value;
		const bytes = value.length <= remaining ? Buffer.byteLength(value) : Infinity;
		if (bytes <= remaining) {
			remaining -= bytes;
			return value;
		}
		const prefix = Buffer.allocUnsafe(remaining);
		const written = prefix.write(value);
		remaining = 0;
		truncated = true;
		return prefix.toString("utf8", 0, written);
	});
}

export function appendSendLog(input: {
	method: string;
	url: string;
	status: number;
	durationMs: number;
	snapshot: HttpSendSnapshot;
	source?: {requestId: string; caseId: string | null; response: HttpSendResult};
}): void {
	const db = getVaultDb();
	const {source} = input;
	// Requests that can run while the vault is locked still get their usual history summary.
	const key = source && getVaultStatus().unlocked ? resolveActiveKeyMaterial() : null;
	const responseEnc = source && key ? vaultEncrypt(serializeSendResponse(source.response), key) : null;
	db.transaction(() => {
		db.prepare(`
			INSERT INTO http_send_log (id, method, url, status, duration_ms, created_at, snapshot_json, request_id, case_id, response_enc)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			nextSnowflakeId(), input.method, input.url, input.status, input.durationMs, unixNow(),
			JSON.stringify(input.snapshot), source?.requestId ?? null, source?.caseId ?? null, responseEnc
		);
		db.prepare(`
			DELETE FROM http_send_log WHERE id IN (
				SELECT id FROM http_send_log ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?
			)
		`).run(SEND_LOG_CAP);
	})();
}

export function getLatestSendResponse(requestId: string, caseId: string | null): HttpSendResult | null {
	const row = getVaultDb().prepare(`
		SELECT response_enc FROM http_send_log WHERE request_id = ? AND case_id IS ?
		ORDER BY created_at DESC, id DESC LIMIT 1
	`).get(requestId, caseId) as {response_enc: string | null} | undefined;
	if (!row?.response_enc) return null;
	requireVaultUnlocked();
	return JSON.parse(vaultDecrypt(row.response_enc, resolveActiveKeyMaterial())) as HttpSendResult;
}

function parseSnapshotJson(raw: string | null): HttpSendSnapshot | null {
	if (raw == null || raw === "") return null;
	try {
		return JSON.parse(raw) as HttpSendSnapshot;
	} catch {
		return null;
	}
}

export function listSendLogs(): HttpSendLog[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT id, method, url, status, duration_ms, created_at, snapshot_json FROM http_send_log ORDER BY created_at DESC, id DESC`
		)
		.all() as SendLogRow[];
	return rows.map((row) => ({
		id: row.id,
		method: row.method,
		url: row.url,
		status: row.status,
		durationMs: row.duration_ms,
		createdAt: row.created_at,
		snapshot: parseSnapshotJson(row.snapshot_json)
	}));
}
