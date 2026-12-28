import path from "../../../storage/git.js";
import {createHash, execFile, randomUUID} from "../../../storage/git.js";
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

async function registrationRoot(input: string): Promise<string> {
	// Accept only absolute paths in the service host's filesystem. Windows
	// canonical paths may already carry a verbatim drive prefix.
	const value = input.replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, "");
	if (!path.isAbsolute(value) || /^[/\\]{2}/.test(value)) throw fail(400, "请选择服务端的仓库绝对路径");
	const root = await resolveWorktreeRoot(value);
	if (/^\\\\\?\\UNC\\/i.test(root)) throw fail(400, "请选择服务端本地仓库");
	return root;
}

export async function createGitRepo(input: {path: string; name?: string}): Promise<GitRepo> {
	const root = await registrationRoot(input.path);
	const name = (input.name ?? "").trim() || path.basename(root);
	if (!name) throw fail(400, "名称不能为空");
	const existing = getVaultDb().prepare(`SELECT id FROM git_repo WHERE path = ?`).get(root);
	if (existing) throw fail(400, "该仓库已登记");
	const id = randomUUID();
	const now = unixNow();
	getVaultDb()
		.prepare(`INSERT INTO git_repo (id, update_at, name, path, remote_digest) VALUES (?, ?, ?, ?, ?)`)
		.run(id, now, name, root, await remoteDigest(root));
	return {id, name, path: root, updateAt: now};
}

// Never store or return a configured URL. Ignore URL credentials and query
// parameters so a rotated token does not look like a different repository.
async function remoteDigest(root: string): Promise<string | null> {
	try {
		const {stdout} = await execFile("git", ["-C", root, "config", "--local", "-z", "--get-regexp", "^remote[.].*[.](url|pushurl)$"]);
		const entries = stdout.split("\0").filter(Boolean).map(entry => {
			const i = entry.indexOf("\n");
			const address = entry.slice(i + 1).replace(/^([a-z]+:\/\/)[^/]*@/i, "$1").replace(/[?#].*$/s, "");
			return [entry.slice(0, i), address];
		}).sort();
		return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
	} catch (err) {
		// Git exits with 1 when no remote is configured. Other failures mean unknown.
		return (err as {code?: number}).code === 1 ? "" : null;
	}
}

export async function rememberRemotes(repo: GitRepo): Promise<void> {
	const digest = await remoteDigest(repo.path);
	if (digest !== null) {
		getVaultDb().prepare("UPDATE git_repo SET remote_digest=? WHERE id=? AND path=? AND remote_digest IS NOT ?")
			.run(digest, repo.id, repo.path, digest);
	}
}

type RelocateInput = {path: string; expectedPath: string; preview: boolean; syncName?: boolean};

export async function relocateGitRepo(id: string, input: RelocateInput) {
	if (typeof input?.path !== "string" || typeof input.expectedPath !== "string" || typeof input.preview !== "boolean"
		|| (input.syncName !== undefined && typeof input.syncName !== "boolean")) throw fail(400, "重新定位参数不合法");
	const repo = getGitRepo(id);
	if (repo.path !== input.expectedPath) throw fail(409, "仓库路径已变化，请刷新后重试");
	const root = await registrationRoot(input.path);
	const name = path.basename(root);
	if (!name) throw fail(400, "名称不能为空");
	const db = getVaultDb();
	const existing = db.prepare("SELECT id FROM git_repo WHERE path=? AND id<>?").get(root, id) as {id: string} | undefined;
	if (existing && !input.preview) throw fail(409, "该仓库已登记");
	const digest = await remoteDigest(root);
	if (input.preview) {
		const row = db.prepare("SELECT remote_digest FROM git_repo WHERE id=?").get(id) as {remote_digest: string | null};
		const previous = await remoteDigest(repo.path) ?? row.remote_digest;
		return {path: root, name, existingId: existing?.id, remoteChanged: previous !== null && digest !== null && previous !== digest};
	}
	const now = unixNow();
	const next = input.syncName ? name : repo.name;
	const result = db.prepare("UPDATE git_repo SET path=?, name=?, update_at=?, remote_digest=? WHERE id=? AND path=?")
		.run(root, next, now, digest, id, input.expectedPath);
	if (!result.changes) throw fail(409, "仓库路径已变化，请刷新后重试");
	return {id, name: next, path: root, updateAt: now};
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
