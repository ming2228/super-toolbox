import {nextSnowflakeId} from "./snowflake.js";
import {getVaultDb, unixNow} from "./vaultDb.js";
import {getProject, getQuickSqlActive, setQuickSqlActive} from "./sqlProjectStore.js";

const NAME_MAX = 255;

export type SqlFolder = {
	id: string;
	projectId: string;
	parentId: string | null;
	name: string;
	sortOrder: number;
	updateAt: number;
};

export type SqlSnippetMeta = {
	id: string;
	projectId: string;
	folderId: string | null;
	name: string;
	sortOrder: number;
	updateAt: number;
};

export type SqlSnippet = SqlSnippetMeta & {content: string};

type FolderRow = {
	id: string;
	project_id: string;
	parent_id: string | null;
	name: string;
	sort_order: number;
	update_at: number;
};

type SnippetRow = {
	id: string;
	project_id: string;
	folder_id: string | null;
	name: string;
	content: string;
	sort_order: number;
	update_at: number;
};

function normalizeName(name: string): string {
	const n = name.trim();
	if (!n) throw Object.assign(new Error("名称不能为空"), {statusCode: 400});
	if (n.length > NAME_MAX) throw Object.assign(new Error("名称过长"), {statusCode: 400});
	return n;
}

function folderRowToPublic(row: FolderRow): SqlFolder {
	return {
		id: row.id,
		projectId: row.project_id,
		parentId: row.parent_id,
		name: row.name,
		sortOrder: row.sort_order,
		updateAt: row.update_at
	};
}

function snippetRowToMeta(row: SnippetRow): SqlSnippetMeta {
	return {
		id: row.id,
		projectId: row.project_id,
		folderId: row.folder_id,
		name: row.name,
		sortOrder: row.sort_order,
		updateAt: row.update_at
	};
}

function snippetRowToFull(row: SnippetRow): SqlSnippet {
	return {...snippetRowToMeta(row), content: row.content};
}

function getFolderRow(id: string): FolderRow | null {
	return (
		(getVaultDb()
			.prepare(`SELECT id, project_id, parent_id, name, sort_order, update_at FROM sql_folder WHERE id = ?`)
			.get(id) as FolderRow | undefined) ?? null
	);
}

function getSnippetRow(id: string): SnippetRow | null {
	return (
		(getVaultDb()
			.prepare(`SELECT id, project_id, folder_id, name, content, sort_order, update_at FROM sql_snippet WHERE id = ?`)
			.get(id) as SnippetRow | undefined) ?? null
	);
}

function requireFolderRow(id: string): FolderRow {
	const row = getFolderRow(id);
	if (!row) throw Object.assign(new Error("文件夹不存在"), {statusCode: 404});
	return row;
}

function requireFolderInProject(id: string, projectId: string): FolderRow {
	const row = requireFolderRow(id);
	if (row.project_id !== projectId) {
		throw Object.assign(new Error("文件夹不属于该项目"), {statusCode: 400});
	}
	return row;
}

function requireSnippetRow(id: string): SnippetRow {
	const row = getSnippetRow(id);
	if (!row) throw Object.assign(new Error("SQL 不存在"), {statusCode: 404});
	return row;
}

function assertUniqueFolderName(projectId: string, parentId: string | null, name: string, excludeId?: string): void {
	const row = parentId == null
		? (getVaultDb()
				.prepare(`SELECT id FROM sql_folder WHERE project_id = ? AND parent_id IS NULL AND name = ? AND id != ?`)
				.get(projectId, name, excludeId ?? "") as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM sql_folder WHERE project_id = ? AND parent_id = ? AND name = ? AND id != ?`)
				.get(projectId, parentId, name, excludeId ?? "") as {id: string} | undefined);
	if (row) throw Object.assign(new Error("同级文件夹名称已存在"), {statusCode: 400});
}

function assertUniqueSnippetName(projectId: string, folderId: string | null, name: string, excludeId?: string): void {
	const row = folderId == null
		? (getVaultDb()
				.prepare(`SELECT id FROM sql_snippet WHERE project_id = ? AND folder_id IS NULL AND name = ? AND id != ?`)
				.get(projectId, name, excludeId ?? "") as {id: string} | undefined)
		: (getVaultDb()
				.prepare(`SELECT id FROM sql_snippet WHERE project_id = ? AND folder_id = ? AND name = ? AND id != ?`)
				.get(projectId, folderId, name, excludeId ?? "") as {id: string} | undefined);
	if (row) throw Object.assign(new Error("同级 SQL 名称已存在"), {statusCode: 400});
}

function nextFolderSortOrder(projectId: string, parentId: string | null): number {
	const row = parentId == null
		? (getVaultDb()
				.prepare(`SELECT MAX(sort_order) AS m FROM sql_folder WHERE project_id = ? AND parent_id IS NULL`)
				.get(projectId) as {m: number | null})
		: (getVaultDb()
				.prepare(`SELECT MAX(sort_order) AS m FROM sql_folder WHERE project_id = ? AND parent_id = ?`)
				.get(projectId, parentId) as {m: number | null});
	return row.m == null ? 0 : row.m + 1;
}

function nextSnippetSortOrder(projectId: string, folderId: string | null): number {
	const row = folderId == null
		? (getVaultDb()
				.prepare(`SELECT MAX(sort_order) AS m FROM sql_snippet WHERE project_id = ? AND folder_id IS NULL`)
				.get(projectId) as {m: number | null})
		: (getVaultDb()
				.prepare(`SELECT MAX(sort_order) AS m FROM sql_snippet WHERE project_id = ? AND folder_id = ?`)
				.get(projectId, folderId) as {m: number | null});
	return row.m == null ? 0 : row.m + 1;
}

function collectDescendantFolderIds(folderId: string): string[] {
	const result: string[] = [];
	const queue = [folderId];
	while (queue.length > 0) {
		const current = queue.shift()!;
		const children = getVaultDb()
			.prepare(`SELECT id FROM sql_folder WHERE parent_id = ?`)
			.all(current) as {id: string}[];
		for (const child of children) {
			result.push(child.id);
			queue.push(child.id);
		}
	}
	return result;
}

function assertNotSelfOrDescendant(folderId: string, targetParentId: string | null): void {
	if (targetParentId == null) return;
	if (targetParentId === folderId) {
		throw Object.assign(new Error("不能移动到自身或子文件夹"), {statusCode: 400});
	}
	const descendants = collectDescendantFolderIds(folderId);
	if (descendants.includes(targetParentId)) {
		throw Object.assign(new Error("不能移动到自身或子文件夹"), {statusCode: 400});
	}
}

export function listTree(projectId: string): {folders: SqlFolder[]; snippets: SqlSnippetMeta[]} {
	getProject(projectId);
	const folders = getVaultDb()
		.prepare(`SELECT id, project_id, parent_id, name, sort_order, update_at FROM sql_folder WHERE project_id = ?`)
		.all(projectId) as FolderRow[];
	const snippets = getVaultDb()
		.prepare(
			`SELECT id, project_id, folder_id, name, content, sort_order, update_at FROM sql_snippet WHERE project_id = ?`
		)
		.all(projectId) as SnippetRow[];
	return {
		folders: folders.map(folderRowToPublic),
		snippets: snippets.map(snippetRowToMeta)
	};
}

export function createFolder(input: {projectId: string; parentId: string | null; name: string}): SqlFolder {
	getProject(input.projectId);
	const name = normalizeName(input.name);
	if (input.parentId != null) requireFolderInProject(input.parentId, input.projectId);
	assertUniqueFolderName(input.projectId, input.parentId, name);
	const id = nextSnowflakeId();
	const now = unixNow();
	const sortOrder = nextFolderSortOrder(input.projectId, input.parentId);
	getVaultDb()
		.prepare(
			`INSERT INTO sql_folder (id, project_id, parent_id, name, sort_order, update_at) VALUES (?, ?, ?, ?, ?, ?)`
		)
		.run(id, input.projectId, input.parentId, name, sortOrder, now);
	return folderRowToPublic(getFolderRow(id)!);
}

export function updateFolder(
	id: string,
	patch: {name?: string; parentId?: string | null; sortOrder?: number}
): SqlFolder {
	const existing = requireFolderRow(id);
	const nextName = patch.name !== undefined ? normalizeName(patch.name) : existing.name;
	const nextParentId = patch.parentId !== undefined ? patch.parentId : existing.parent_id;
	const nextSortOrder = patch.sortOrder !== undefined ? patch.sortOrder : existing.sort_order;

	if (patch.parentId !== undefined && patch.parentId !== existing.parent_id) {
		if (patch.parentId != null) requireFolderInProject(patch.parentId, existing.project_id);
		assertNotSelfOrDescendant(id, patch.parentId);
	}
	if (nextName !== existing.name || nextParentId !== existing.parent_id) {
		assertUniqueFolderName(existing.project_id, nextParentId, nextName, id);
	}

	const now = unixNow();
	getVaultDb()
		.prepare(`UPDATE sql_folder SET name = ?, parent_id = ?, sort_order = ?, update_at = ? WHERE id = ?`)
		.run(nextName, nextParentId, nextSortOrder, now, id);
	return folderRowToPublic(getFolderRow(id)!);
}

export function deleteFolder(id: string): void {
	requireFolderRow(id);
	const descendantIds = collectDescendantFolderIds(id);
	const allFolderIds = [id, ...descendantIds];
	const db = getVaultDb();
	const placeholders = allFolderIds.map(() => "?").join(", ");
	const active = getQuickSqlActive();
	const activeSnippetDeleted =
		active.snippetId != null &&
		(db
			.prepare(`SELECT 1 FROM sql_snippet WHERE id = ? AND folder_id IN (${placeholders})`)
			.get(active.snippetId, ...allFolderIds) != null);
	db.prepare(`DELETE FROM sql_snippet WHERE folder_id IN (${placeholders})`).run(...allFolderIds);
	db.prepare(`DELETE FROM sql_folder WHERE id IN (${placeholders})`).run(...allFolderIds);
	if (activeSnippetDeleted) {
		setQuickSqlActive({projectId: active.projectId, snippetId: null});
	}
}

export function createSnippet(input: {
	projectId: string;
	folderId: string | null;
	name: string;
	content?: string;
}): SqlSnippet {
	getProject(input.projectId);
	const name = normalizeName(input.name);
	if (input.folderId != null) requireFolderInProject(input.folderId, input.projectId);
	assertUniqueSnippetName(input.projectId, input.folderId, name);
	const id = nextSnowflakeId();
	const now = unixNow();
	const sortOrder = nextSnippetSortOrder(input.projectId, input.folderId);
	const content = input.content ?? "";
	getVaultDb()
		.prepare(
			`INSERT INTO sql_snippet (id, project_id, folder_id, name, content, sort_order, update_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
		)
		.run(id, input.projectId, input.folderId, name, content, sortOrder, now);
	return snippetRowToFull(getSnippetRow(id)!);
}

export function getSnippet(id: string): SqlSnippet {
	return snippetRowToFull(requireSnippetRow(id));
}

export function updateSnippet(
	id: string,
	patch: {name?: string; folderId?: string | null; content?: string; sortOrder?: number}
): SqlSnippet {
	const existing = requireSnippetRow(id);
	const nextName = patch.name !== undefined ? normalizeName(patch.name) : existing.name;
	const nextFolderId = patch.folderId !== undefined ? patch.folderId : existing.folder_id;
	const nextContent = patch.content !== undefined ? patch.content : existing.content;
	const nextSortOrder = patch.sortOrder !== undefined ? patch.sortOrder : existing.sort_order;

	if (patch.folderId !== undefined && patch.folderId != null) {
		requireFolderInProject(patch.folderId, existing.project_id);
	}
	if (nextName !== existing.name || nextFolderId !== existing.folder_id) {
		assertUniqueSnippetName(existing.project_id, nextFolderId, nextName, id);
	}

	const now = unixNow();
	getVaultDb()
		.prepare(`UPDATE sql_snippet SET name = ?, folder_id = ?, content = ?, sort_order = ?, update_at = ? WHERE id = ?`)
		.run(nextName, nextFolderId, nextContent, nextSortOrder, now, id);
	return snippetRowToFull(getSnippetRow(id)!);
}

export function deleteSnippet(id: string): void {
	requireSnippetRow(id);
	getVaultDb().prepare(`DELETE FROM sql_snippet WHERE id = ?`).run(id);
	const active = getQuickSqlActive();
	if (active.snippetId === id) {
		setQuickSqlActive({projectId: active.projectId, snippetId: null});
	}
}
