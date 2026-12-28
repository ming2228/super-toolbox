import {
	CONFIG_ID_JSON_EDITOR_ACTIVE,
	JSON_EDITOR_ACTIVE_NOTE,
	getConfigContent,
	getVaultDb,
	unixNow,
	upsertConfig
} from "./vaultDb.js";

type Large = {parts: number; bytes: number; array: boolean; object?: boolean; revision: number};
export type JsonEditMeta = {id: string; name: string; updateAt: number; bytes?: number; large?: Large};
export type JsonEditFile = JsonEditMeta & {jsonText: string};

type Row = {id: string; update_at: number; name: string; json_text: string; bytes: number; large: string | null};

// SQLite reads the byte count from the record header without loading the text.
const META_COLUMNS = "id, update_at, name, large, octet_length(json_text) AS bytes";

const NAME_MAX = 255;
const MIB = 1024 * 1024;
const EDIT_LIMIT = 200 * MIB;
const UPLOAD_TTL = 24 * 60 * 60;

function failure(statusCode: number, message: string) {
	return Object.assign(new Error(message), {statusCode});
}

// Staging and committed pages share storage. Publishing only moves the manifest.
function expireUploads() {
	const db = getVaultDb();
	const cutoff = unixNow() - UPLOAD_TTL;
	if (!db.prepare("SELECT 1 FROM json_edit_upload WHERE touched < ?").get(cutoff)) return;
	db.transaction(() => {
		db.prepare(`DELETE FROM json_edit_chunk WHERE file_id IN
			(SELECT id FROM json_edit_upload WHERE touched < ?)`).run(cutoff);
		db.prepare("DELETE FROM json_edit_upload WHERE touched < ?").run(cutoff);
	})();
}

export function cancelJsonUpload(id: string) {
	const db = getVaultDb();
	db.transaction(() => {
		if (db.prepare("DELETE FROM json_edit_upload WHERE id = ?").run(id).changes) {
			db.prepare("DELETE FROM json_edit_chunk WHERE file_id = ?").run(id);
		}
	})();
}

function partIndex(index: string) {
	if (!/^(0|[1-9]\d*)$/.test(index) || !Number.isSafeInteger(Number(index))) {
		throw failure(400, "分块编号无效");
	}
	return Number(index);
}

export function readJsonChunk(id: string, index: string) {
	const chunk = getVaultDb().prepare(`SELECT c.content AS text, json_extract(f.large, '$.revision') AS revision
		FROM json_edit_chunk c JOIN json_edit f ON f.id = c.file_id
		WHERE c.file_id = ? AND c.part = ? AND f.large IS NOT NULL`).get(id, partIndex(index));
	if (!chunk) throw failure(404, "分块不存在");
	return chunk;
}

function pageKind(meta: Pick<Large, "array" | "object">) {
	return meta.array ? "array" : meta.object ? "object" : "raw";
}

// Each decoded key must occur exactly once on each side. Keeping keys on their
// original page prevents an edit from shadowing a member on a different page.
function assertSameObjectKeys(id: string, part: number, text: string) {
	const mismatch = getVaultDb().prepare(`SELECT 1 FROM (
		SELECT member.key, 0 AS edited
		FROM json_edit_chunk AS chunk, json_each('{' || chunk.content || '}') AS member
		WHERE chunk.file_id = ? AND chunk.part = ?
		UNION ALL
		SELECT key, 1 AS edited FROM json_each(CASE WHEN json_valid(?3) THEN ?3 ELSE '{}' END)
	) GROUP BY key HAVING COUNT(*) != 2 OR SUM(edited) != 1 LIMIT 1`).get(id, part, "{" + text + "}");
	if (mismatch) throw failure(400, "大对象分页编辑须保留本页所有顶层键，不能新增、删除、重命名或重复");
}

export function writeJsonChunk(id: string, index: string, body: {text: string; revision?: number}) {
	const part = partIndex(index);
	if (!id || id.trim() !== id || typeof body?.text !== "string") throw failure(400, "分块参数无效");
	const bytes = Buffer.byteLength(body.text);
	if (bytes > MIB) throw failure(413, "每块不能超过 1 MiB");
	const db = getVaultDb();
	if (body.revision === undefined) expireUploads();
	return db.transaction(() => {
		const file = db.prepare("SELECT large FROM json_edit WHERE id = ?").get(id) as Pick<Row, "large"> | undefined;
		const large: Large | null = file?.large ? JSON.parse(file.large) : null;
		if (!file && body.revision === undefined) {
			db.prepare(`INSERT INTO json_edit_upload (id, touched) VALUES (?, ?)
				ON CONFLICT(id) DO UPDATE SET touched = excluded.touched`).run(id, unixNow());
		} else {
			if (!large || large.revision !== body.revision) throw failure(409, "文件已变更，请重新打开");
			if (large.bytes > EDIT_LIMIT || pageKind(large) === "raw") throw failure(403, "此文件只读");
			if (part >= large.parts) throw failure(400, "分块编号超出范围");
			const old = db.prepare("SELECT bytes FROM json_edit_chunk WHERE file_id = ? AND part = ?")
				.get(id, part) as {bytes: number} | undefined;
			if (!old) throw failure(404, "分块不存在");
			large.bytes += bytes - old.bytes;
			if (large.bytes > EDIT_LIMIT) throw failure(413, "编辑后文件不能超过 200 MiB");
			if (large.object) assertSameObjectKeys(id, part, body.text);
			large.revision++;
		}

		// Validate each possible page wrapper once without materializing a JS object tree.
		const {kind} = db.prepare(`INSERT INTO json_edit_chunk (file_id, part, bytes, content, kind)
			VALUES (?, ?, ?, ?, CASE
				WHEN instr(?4, char(0)) OR trim(?4, char(9,10,13,32)) = '' THEN 'raw'
				WHEN json_valid('[' || ?4 || ']') THEN 'array'
				WHEN json_valid('{' || ?4 || '}') THEN 'object'
				ELSE 'raw' END)
			ON CONFLICT(file_id, part) DO UPDATE SET
				content = excluded.content, bytes = excluded.bytes, kind = excluded.kind
			RETURNING kind`).get(id, part, bytes, body.text) as {kind: string};
		if (!large) return {ok: true};
		if (kind !== pageKind(large)) throw failure(400, "分页内容必须是非空的有效 JSON 成员");
		db.prepare("UPDATE json_edit SET large = ?, update_at = ? WHERE id = ?")
			.run(JSON.stringify(large), unixNow(), id);
		return large;
	})();
}

export type JsonUpload = Omit<Large, "revision"> & {name: string};

export function finishJsonUpload(id: string, body: JsonUpload): JsonEditFile {
	if (typeof body?.name !== "string" || !Number.isSafeInteger(body.parts) || body.parts < 1 ||
		!Number.isSafeInteger(body.bytes) || body.bytes < 0 || typeof body.array !== "boolean" ||
		(body.object !== undefined && typeof body.object !== "boolean") || (body.array && body.object)) {
		throw failure(400, "文件参数无效");
	}
	const name = normalizeName(body.name);
	const db = getVaultDb();
	expireUploads();
	return db.transaction(() => {
		if (!db.prepare("DELETE FROM json_edit_upload WHERE id = ?").run(id).changes) {
			throw failure(409, "上传不存在或已过期");
		}
		assertUniqueName(name);
		const kind = pageKind(body);
		const stats = db.prepare(`SELECT COUNT(*) AS parts, MAX(part) AS last, SUM(bytes) AS bytes,
			SUM(kind != ?) AS invalid FROM json_edit_chunk WHERE file_id = ?`).get(kind, id) as
			{parts: number; last: number; bytes: number; invalid: number};
		if (stats.parts !== body.parts || stats.last !== body.parts - 1) throw failure(400, "文件分块不完整");
		if (kind !== "raw" && stats.invalid) throw failure(400, "分页内容必须是非空的有效 JSON 成员");
		// Include outer delimiters and separators. Preserve source size if imported whitespace was removed.
		const bytes = Math.max(body.bytes, stats.bytes + (kind === "raw" ? 0 : body.parts + 1));
		const large: Large = {parts: body.parts, bytes, array: body.array, ...(body.object && {object: true}), revision: 1};
		db.prepare(`INSERT INTO json_edit (id, update_at, name, json_text, large) VALUES (?, ?, ?, '', ?)`)
			.run(id, unixNow(), name, JSON.stringify(large));
		return getJsonEditFile(id);
	})();
}

function normalizeName(name: string): string {
	const n = name.trim();
	if (!n) throw Object.assign(new Error("文件名不能为空"), {statusCode: 400});
	if (n.length > NAME_MAX) throw Object.assign(new Error("文件名过长"), {statusCode: 400});
	return n;
}

function assertUniqueName(name: string, excludeId?: string): void {
	const row = excludeId
		? (getVaultDb()
				.prepare(`SELECT id FROM json_edit WHERE name = ? AND id != ?`)
				.get(name, excludeId) as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM json_edit WHERE name = ?`)
				.get(name) as {id: string} | undefined);
	if (row) throw Object.assign(new Error("文件名已存在"), {statusCode: 400});
}

function rowToMeta(row: Omit<Row, "json_text">): JsonEditMeta {
	return {
		id: row.id, name: row.name, updateAt: row.update_at,
		...(row.large ? {large: JSON.parse(row.large)} : {bytes: row.bytes})
	};
}

function rowToFile(row: Row): JsonEditFile {
	return {...rowToMeta(row), jsonText: row.json_text};
}

function getRow(id: string): Row | null {
	return (
		(getVaultDb().prepare(`SELECT ${META_COLUMNS}, json_text FROM json_edit WHERE id = ?`).get(id) as Row | undefined) ??
		null
	);
}

export function listJsonEditFiles(): JsonEditMeta[] {
	expireUploads();
	const rows = getVaultDb()
		.prepare(`SELECT ${META_COLUMNS} FROM json_edit ORDER BY update_at DESC`)
		.all() as Omit<Row, "json_text">[];
	return rows.map(rowToMeta);
}

export function getJsonEditFile(id: string): JsonEditFile {
	const row = getRow(id);
	if (!row) throw Object.assign(new Error("文件不存在"), {statusCode: 404});
	return rowToFile(row);
}

export function createJsonEditFile(input: {
	id: string;
	name: string;
	jsonText: string;
}): JsonEditFile {
	const id = input.id?.trim();
	if (!id) throw Object.assign(new Error("id 不能为空"), {statusCode: 400});
	if (getRow(id)) throw Object.assign(new Error("文件 id 已存在"), {statusCode: 400});
	if (getVaultDb().prepare("SELECT 1 FROM json_edit_upload WHERE id = ?").get(id)) {
		throw failure(409, "文件正在上传");
	}
	if (input.jsonText === undefined || input.jsonText === null) {
		throw Object.assign(new Error("json_text 不能为空"), {statusCode: 400});
	}
	const name = normalizeName(input.name);
	assertUniqueName(name);
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO json_edit (id, update_at, name, json_text) VALUES (?, ?, ?, ?)`
		)
		.run(id, now, name, input.jsonText);
	return getJsonEditFile(id);
}

export function updateJsonEditFile(
	id: string,
	patch: {name?: string; jsonText?: string | null}
): JsonEditFile {
	const row = getRow(id);
	if (!row) throw Object.assign(new Error("文件不存在"), {statusCode: 404});
	if (patch.name === undefined && patch.jsonText === undefined) {
		throw Object.assign(new Error("没有可更新的字段"), {statusCode: 400});
	}
	if (patch.jsonText === null) {
		throw Object.assign(new Error("json_text 不能为空"), {statusCode: 400});
	}
	if (row.large && patch.jsonText !== undefined) throw failure(409, "分块文件只能按页保存");
	let name = row.name;
	if (patch.name !== undefined) {
		name = normalizeName(patch.name);
		assertUniqueName(name, id);
	}
	const jsonText = patch.jsonText !== undefined ? patch.jsonText : row.json_text;
	const now = unixNow();
	getVaultDb()
		.prepare(`UPDATE json_edit SET update_at = ?, name = ?, json_text = ? WHERE id = ?`)
		.run(now, name, jsonText, id);
	return getJsonEditFile(id);
}

export function deleteJsonEditFile(id: string): void {
	const result = getVaultDb().prepare(`DELETE FROM json_edit WHERE id = ?`).run(id);
	if (result.changes === 0) {
		throw Object.assign(new Error("文件不存在"), {statusCode: 404});
	}
	const active = getConfigContent(CONFIG_ID_JSON_EDITOR_ACTIVE)?.trim() || null;
	if (active === id) {
		upsertConfig(CONFIG_ID_JSON_EDITOR_ACTIVE, "", JSON_EDITOR_ACTIVE_NOTE);
	}
}

export function clearJsonEditFiles(): void {
	const db = getVaultDb();
	db.transaction(() => {
		db.exec("DELETE FROM json_edit_chunk; DELETE FROM json_edit_upload; DELETE FROM json_edit;");
		upsertConfig(CONFIG_ID_JSON_EDITOR_ACTIVE, "", JSON_EDITOR_ACTIVE_NOTE);
	})();
}

export function getJsonEditActiveFileId(): string | null {
	const raw = getConfigContent(CONFIG_ID_JSON_EDITOR_ACTIVE);
	const id = raw?.trim() || null;
	if (!id) return null;
	if (!getRow(id)) {
		upsertConfig(CONFIG_ID_JSON_EDITOR_ACTIVE, "", JSON_EDITOR_ACTIVE_NOTE);
		return null;
	}
	return id;
}

export function setJsonEditActiveFileId(id: string | null): void {
	if (id === null || id === "") {
		upsertConfig(CONFIG_ID_JSON_EDITOR_ACTIVE, "", JSON_EDITOR_ACTIVE_NOTE);
		return;
	}
	if (!getRow(id)) {
		throw Object.assign(new Error("文件不存在"), {statusCode: 400});
	}
	upsertConfig(CONFIG_ID_JSON_EDITOR_ACTIVE, id, JSON_EDITOR_ACTIVE_NOTE);
}
