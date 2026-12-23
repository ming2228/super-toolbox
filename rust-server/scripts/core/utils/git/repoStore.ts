import path from "../../../storage/git.js";
import {randomUUID} from "../../../storage/git.js";
import {getVaultDb, unixNow} from "../vaultDb.js";
import {resolveWorktreeRoot} from "./paths.js";

export type GitRepo = {id: string; name: string; path: string; updateAt: number};

type Row = {id: string; name: string; path: string; update_at: number};

function toRepo(row: Row): GitRepo {
	return {id: row.id, name: row.name, path: row.path, updateAt: row.update_at};
}

function fail(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

export function listGitRepos(): GitRepo[] {
	const rows = getVaultDb().prepare(`SELECT id, name, path, update_at FROM git_repo ORDER BY name, id`).all() as Row[];
	return rows.map(toRepo);
}

export function getGitRepo(id: string): GitRepo {
	const row = getVaultDb()
		.prepare(`SELECT id, name, path, update_at FROM git_repo WHERE id = ?`)
		.get(id) as Row | undefined;
	if (!row) throw fail(404, "仓库不存在");
	return toRepo(row);
}

export async function createGitRepo(input: {path: string; name?: string}): Promise<GitRepo> {
	// Accept only absolute paths in the service host's filesystem. Windows
	// canonical paths may already carry a verbatim drive prefix.
	const value = input.path.replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, "");
	if (!path.isAbsolute(value) || /^[/\\]{2}/.test(value)) throw fail(400, "请选择服务端的仓库绝对路径");
	const root = await resolveWorktreeRoot(value);
	const name = (input.name ?? "").trim() || path.basename(root);
	if (!name) throw fail(400, "名称不能为空");
	const existing = getVaultDb().prepare(`SELECT id FROM git_repo WHERE path = ?`).get(root);
	if (existing) throw fail(400, "该仓库已登记");
	const id = randomUUID();
	const now = unixNow();
	getVaultDb()
		.prepare(`INSERT INTO git_repo (id, update_at, name, path) VALUES (?, ?, ?, ?)`)
		.run(id, now, name, root);
	return {id, name, path: root, updateAt: now};
}

export function renameGitRepo(id: string, name: string): GitRepo {
	const repo = getGitRepo(id);
	const next = name.trim();
	if (!next) throw fail(400, "名称不能为空");
	const now = unixNow();
	getVaultDb().prepare(`UPDATE git_repo SET name = ?, update_at = ? WHERE id = ?`).run(next, now, repo.id);
	return {...repo, name: next, updateAt: now};
}

export function deleteGitRepo(id: string): void {
	const db = getVaultDb();
	db.transaction(() => {
		const result = db.prepare("DELETE FROM git_repo WHERE id = ?").run(id);
		if (result.changes === 0) throw fail(404, "仓库不存在");
		db.prepare("DELETE FROM git_https_choice WHERE repo = ?").run(id);
	})();
}
