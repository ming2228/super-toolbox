import {
	CONFIG_ID_JSON_EDITOR_ACTIVE,
	JSON_EDITOR_ACTIVE_NOTE,
	getConfigContent,
	getVaultDb,
	unixNow,
	upsertConfig
} from "./vaultDb.js";

export type JsonEditMeta = {id: string; name: string; updateAt: number};
export type JsonEditFile = JsonEditMeta & {jsonText: string};

type Row = {id: string; update_at: number; name: string; json_text: string};

const NAME_MAX = 255;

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

function rowToMeta(row: Row): JsonEditMeta {
	return {id: row.id, name: row.name, updateAt: row.update_at};
}

function rowToFile(row: Row): JsonEditFile {
	return {...rowToMeta(row), jsonText: row.json_text};
}

function getRow(id: string): Row | null {
	return (
		(getVaultDb().prepare(`SELECT * FROM json_edit WHERE id = ?`).get(id) as Row | undefined) ??
		null
	);
}

export function listJsonEditFiles(): JsonEditMeta[] {
	const rows = getVaultDb()
		.prepare(`SELECT id, update_at, name FROM json_edit ORDER BY update_at DESC`)
		.all() as Omit<Row, "json_text">[];
	return rows.map((r) => ({id: r.id, name: r.name, updateAt: r.update_at}));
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
	getVaultDb().prepare(`DELETE FROM json_edit`).run();
	upsertConfig(CONFIG_ID_JSON_EDITOR_ACTIVE, "", JSON_EDITOR_ACTIVE_NOTE);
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
