import fs, {Buffer, createHash, type Stats} from "../../../storage/git.js";
import type {GitFileChange} from "./parse.js";
import {assertRepoFilePath} from "./paths.js";
import {commitMessage, gitIn, gitOut, readWorkingDiff, resolveWorktree} from "./read.js";

type FileChange = GitFileChange & {staged: boolean; unstaged: boolean};
export type CommitSelection = {title: string; description?: string; version: string; paths: string[]; stagedOnly: boolean};

function fail(statusCode: number, message: string) {
	return Object.assign(new Error(message), {statusCode});
}

async function rootOf(repoPath: string, worktreePath?: string) {
	const dir = await resolveWorktree(repoPath, worktreePath);
	// Porcelain paths are relative to the root even when the caller supplied a subdirectory.
	return (await gitOut(["-C", dir, "rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
}

function names(file: FileChange) {
	return file.oldPath ? [file.oldPath, file.path] : [file.path];
}

export function fileStat(root: string, name: string): Stats | undefined {
	assertRepoFilePath(name);
	const parts = name.split("/");
	let path = root;
	for (const [i, part] of parts.entries()) {
		if (!part || part === "." || part.toLowerCase() === ".git") throw fail(400, "文件路径不合法");
		path = fs.join(path, part);
		try {
			const stat = fs.lstatSync(path);
			if (i === parts.length - 1) return stat;
			if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail(400, "路径包含符号链接目录或非目录，禁止访问");
		} catch (e) {
			if ((e as {code?: string}).code === "ENOENT") return;
			throw e;
		}
	}
}

// Reject rather than truncate. Every destructive action relies on a complete snapshot.
const maxChanges = 2000;
const maxBytes = 256 * 1024 * 1024;

// Porcelain v2 includes the branch, HEAD, file modes and object IDs for every
// index change. Use NUL records, preserving whitespace and newlines in names.
async function status(root: string) {
	const raw = await gitOut(["--no-optional-locks", "-C", root, "status", "--porcelain=v2", "--branch",
		"--no-ahead-behind", "--renames", "--ignore-submodules=none", "--untracked-files=all", "-z"]);
	if (raw.includes("\uFFFD")) throw fail(400, "文件路径编码无法安全识别");
	const entries = raw.split("\0");
	const changes = new Map<string, FileChange>();
	const untracked = new Set<string>();
	const submodules = new Set<string>();
	let branch: string | null = null;
	let head = "";
	let conflicts = false;
	for (let i = 0; i < entries.length; i++) {
		const record = entries[i];
		if (!record) continue;
		if (record.startsWith("# branch.oid ")) head = record.slice(13).replace(/^\(initial\)$/, "");
		if (record.startsWith("# branch.head ")) branch = record.slice(14) === "(detached)" ? null : record.slice(14);
		if (record[0] === "#") continue;
		if (changes.size >= maxChanges) throw fail(413, "工作区过大，变更超过 2000 项，请检查 .gitignore 或分批处理");
		if (record[0] === "?") {
			const path = record.slice(2);
			untracked.add(path);
			// A staged deletion followed by recreating the file produces two records.
			const prior = changes.get(path);
			changes.set(path, {path, status: prior ? "M" : "A", staged: !!prior, unstaged: true});
			continue;
		}
		const fields = record.split(" ");
		const [kind, xy] = fields;
		if (!["1", "2", "u"].includes(kind)) throw fail(400, "无法识别 Git 文件状态");
		const path = fields.slice(kind === "1" ? 8 : kind === "2" ? 9 : 10).join(" ");
		const source = kind === "2" ? entries[++i] : undefined;
		if (kind === "u") conflicts = true;
		if (fields[2].startsWith("S") || fields.slice(3, 6).includes("160000")) submodules.add(path);
		const status = xy.includes("R") ? "R" : /[AC]/.test(xy) ? "A" : xy.includes("D") ? "D" : "M";
		const file: FileChange = {path, status, staged: xy[0] !== ".", unstaged: xy[1] !== "."};
		if (status === "R") file.oldPath = source;
		changes.set(path, file);
	}
	return {branch, head, files: [...changes.values()], raw, conflicts, untracked, submodules};
}

// Polling only needs a change signal. Keep the content-based snapshot below
// for commit/discard guards, where metadata alone would not be sufficient.
export async function readRevision(repoPath: string, worktreePath?: string) {
	const root = worktreePath && worktreePath !== repoPath ? await rootOf(repoPath, worktreePath) : repoPath;
	const state = await status(root);
	const refs = await gitOut(["-C", root, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)%00%(symref)",
		"refs/heads", "refs/remotes", "refs/tags", "refs/stash"]);
	// Dropping a non-top entry leaves refs/stash unchanged.
	const branches = refs.replace(/^refs\/stash\0[^\n]*\n?/m, "");
	const stash = branches === refs ? "" : await gitOut(["-C", root, "stash", "list", "--format=%H"]);
	const metadata = state.files.filter(file => file.unstaged && file.status !== "D").map(file => {
		const stat = fileStat(root, file.path.replace(/\/$/, ""));
		return stat && [stat.size, stat.mtime, stat.executable];
	});
	const records = state.raw.replace(/^(?:# [^\0]*\0)+/, "");
	const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	return {
		refs: digest([state.head, state.branch, branches]),
		worktree: digest([records, metadata]),
		stash: digest(stash)
	};
}

async function snapshot(root: string) {
	const state = await status(root);
	const gitDir = (await gitOut(["-C", root, "rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
	const mergePath = fs.join(gitDir, "MERGE_HEAD");
	const merge = fs.existsSync(mergePath) ? fs.readFileSync(mergePath, "utf8") : "";
	const hash = createHash("sha256").update(JSON.stringify([root, state.raw, merge]));
	// Hash raw bytes in Git without writing objects, following symlinks or loading
	// large binaries into QuickJS. Keep argument batches below the Windows limit.
	// Check the entire byte budget before reading any file content. Include staged
	// files because Git filters can hide raw changes from the index.
	const pending: {name: string; stat?: Stats}[] = [];
	let bytes = 0;
	for (const file of state.files) {
		for (const name of names(file)) {
			if (name.endsWith("/")) continue;
			const stat = fileStat(root, name);
			if (stat?.isFile()) bytes += stat.size;
			if (bytes > maxBytes) throw fail(413, "工作区过大，待检查的文件超过 256 MiB，请检查 .gitignore 或分批处理");
			pending.push({name, stat});
		}
	}
	let batch: string[] = [];
	let length = 0;
	async function flush() {
		if (batch.length) hash.update(await gitOut(["-C", root, "hash-object", "--no-filters", "--", ...batch]));
		batch = [];
		length = 0;
	}
	for (const {name, stat} of pending) {
		if (stat?.isFile()) {
			if (length + name.length > 12000) await flush();
			batch.push(name);
			length += name.length + 3;
			hash.update(stat.executable ? "x" : "f");
		} else if (stat?.isSymbolicLink()) {
			hash.update(JSON.stringify(["link", fs.readlinkSync(fs.join(root, name))]));
		} else hash.update(stat ? "d" : "-");
	}
	await flush();
	const version = hash.digest("hex");
	const {branch, head, files} = state;
	return {value: {branch, head, files, version, untrackedCount: state.untracked.size, conflicts: state.conflicts}, gitDir, merge, conflicts: state.conflicts,
		untracked: state.untracked, submodules: state.submodules};
}

export async function readSelection(repoPath: string, worktreePath?: string) {
	return (await snapshot(await rootOf(repoPath, worktreePath))).value;
}

async function guarded(root: string, version: string) {
	if (typeof version !== "string" || !version) throw fail(400, "请先加载文件列表");
	const state = await snapshot(root);
	if (state.value.version !== version) throw fail(409, "分支、暂存区或工作区已变化，请刷新后重试");
	if (state.conflicts) throw fail(400, "存在未解决的冲突，请先解决并暂存冲突文件");
	for (const name of ["REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
		if (fs.existsSync(fs.join(state.gitDir, name))) throw fail(400, "请先完成或中止正在进行的撤销、拣选或变基");
	}
	return state;
}

function validatePaths(root: string, files: FileChange[], selected: FileChange[], submodules: Set<string>) {
	const paths = new Set(files.map(file => file.path));
	const sources = new Set(files.map(file => file.oldPath).filter(Boolean));
	const targets = new Set(selected.flatMap(names));
	// Even literal pathspecs recurse. A deleted file can share its name with
	// a directory of newly staged files that is missing on disk.
	for (const path of files.flatMap(names)) {
		for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
			const parent = path.slice(0, slash);
			if (targets.has(parent) || (targets.has(path) && (paths.has(parent) || sources.has(parent)))) {
				throw fail(400, "文件与目录路径重叠，无法安全操作单个文件");
			}
		}
	}
	for (const file of selected) {
		if (submodules.has(file.path)) throw fail(400, "暂不支持操作子模块");
		if (sources.has(file.path)) throw fail(400, "该路径也是重命名的源文件，请先处理重命名");
		for (const name of names(file)) {
			const stat = fileStat(root, name);
			if (stat && !stat.isFile() && !stat.isSymbolicLink()) throw fail(400, "不支持操作目录、子模块或特殊文件");
			if (name === file.oldPath && (stat || paths.has(name))) throw fail(400, "重命名前的路径已有文件，请先处理该文件");
		}
	}
}

export async function readSelectionDiff(repoPath: string, path: string, stagedOnly: boolean, worktreePath?: string) {
	const root = await rootOf(repoPath, worktreePath);
	const {files, untracked, submodules} = await status(root);
	const file = files.find(item => item.path === path);
	if (!file) throw fail(409, "文件状态已变化，请刷新后重试");
	validatePaths(root, files, [file], submodules);
	const args = ["--literal-pathspecs", "-c", "core.quotepath=false", "-C", root, "diff",
		"-M", "--no-color", "--no-ext-diff", "--no-textconv"];
	if (stagedOnly) return gitOut([...args, "--cached", "--", ...names(file)]);
	if (!file.staged || !untracked.has(path)) return readWorkingDiff(repoPath, path, root);
	// HEAD vs working tree normally omits a replacement that is untracked
	// after a staged deletion. Compare using a private copy of the HEAD tree.
	const dir = fs.mkdtempSync();
	const indexFile = fs.join(dir, "base");
	try {
		await gitOut(["-C", root, "read-tree", "HEAD"], {indexFile});
		return await gitOut([...args, "HEAD", "--", path], {indexFile});
	} finally {
		fs.rmSync(indexFile + ".lock");
		fs.rmSync(indexFile);
		fs.rmSync(dir, {recursive: true, force: true});
	}
}

// Hooks run against the partial index. If a hook stages other files or rewrites
// the selected tree, stop before Git writes the commit. Never edit the real hooks.
async function guardCommitHooks(root: string, dir: string, partial: string, temporary: string[]) {
	const hooks = (await gitOut(["-C", root, "rev-parse", "--path-format=absolute", "--git-path", "hooks"])).replace(/\r?\n$/, "");
	if (!fs.existsSync(hooks) || !fs.statSync(hooks).isDirectory()) return [];
	const before = ["pre-commit", "prepare-commit-msg", "commit-msg"];
	const active = (name: string) => {
		const file = fs.join(hooks, name);
		if (!fs.existsSync(file)) return false;
		const stat = fs.statSync(file);
		return stat.isFile() && (fs.sep === "\\" || stat.executable);
	};
	if (!before.some(active)) return [];
	// The temporary hook directory has no scripts yet. Older versions may support
	// pathspec files but lack the command used to forward an active commit hook.
	try {
		await gitOut(["-C", root, "-c", "core.hooksPath=" + dir, "hook", "run", "--ignore-missing", "pre-commit"]);
	} catch {
		throw fail(400, "当前 Git 无法安全执行此仓库的提交钩子，请在「Git 环境」中切换版本");
	}
	const tree = (await gitOut(["-C", root, "write-tree"], {indexFile: partial})).trim();
	// Pass the original path as a config value. No user input is interpolated
	// into the scripts. Forward stdin, arguments and exit status for other hooks.
	for (const name of [...before, "post-commit", "reference-transaction", "post-index-change", "pre-auto-gc"]) {
		if (!active(name)) continue;
		const file = fs.join(dir, name);
		const script = [
			"#!/bin/sh", "set -e", 'hooks=$(git config --get toolbox.originalHooks)',
			...(before.includes(name) ? [
				`git -c core.hooksPath="$hooks" hook run ${name} -- "$@"`,
				`test "$(git write-tree)" = "${tree}" || { echo '提交钩子修改了暂存内容，请检查文件并重新提交' >&2; exit 1; }`
			] : [`exec "$hooks/${name}" "$@"`])
		].join("\n") + "\n";
		fs.writeFileSync(file, Buffer.from(script), {flag: "wx", mode: 0o755});
		temporary.push(file);
	}
	return ["-c", "toolbox.originalHooks=" + hooks, "-c", "core.hooksPath=" + dir];
}

export async function commitSelection(repoPath: string, body: CommitSelection, worktreePath?: string) {
	if (typeof body?.title !== "string" || (body.description !== undefined && typeof body.description !== "string")) {
		throw fail(400, "提交信息不合法");
	}
	const message = commitMessage(body.title, body.description ?? "");
	if (typeof body.stagedOnly !== "boolean" || !Array.isArray(body.paths) || body.paths.some(path => typeof path !== "string")) {
		throw fail(400, "请选择要提交的文件和提交方式");
	}
	const root = await rootOf(repoPath, worktreePath);
	const {value: {files}, gitDir, merge, submodules} = await guarded(root, body.version);
	const requested = new Set(body.paths);
	const selected = files.filter(file => requested.has(file.path));
	if (selected.length !== body.paths.length || (!selected.length && !merge)) throw fail(400, "请选择有效且不重复的文件");
	if (body.stagedOnly && selected.some(file => !file.staged)) throw fail(400, "只能选择已暂存的文件");
	const excluded = files.filter(file => file.staged && !requested.has(file.path)).flatMap(names);
	if (merge && !body.stagedOnly) throw fail(400, "合并提交只能使用已暂存的解决结果");
	if (merge && excluded.length) throw fail(400, "合并提交必须包含所有已暂存文件");
	validatePaths(root, files, selected, submodules);

	// Keep two private indexes. One is the user's next index, the other only
	// contains the selected changes and is passed to git commit (including hooks).
	const dir = fs.mkdtempSync();
	const next = fs.join(dir, "next");
	const partial = fs.join(dir, "partial");
	const index = fs.join(gitDir, "index");
	const lock = index + ".lock";
	const args = ["--literal-pathspecs", "-C", root];
	const pathspec = ["--pathspec-from-file=-", "--pathspec-file-nul"];
	const temporary: string[] = [];
	let locked = false;
	try {
		if (fs.existsSync(index)) fs.writeFileSync(next, fs.readFileSync(index));
		else await gitOut([...args, "read-tree", "--empty"], {indexFile: next});
		const working = selected.filter(file => file.unstaged).map(file => file.path);
		if (!body.stagedOnly && working.length) {
			await gitIn([...args, "add", "-A", ...pathspec], working.join("\0") + "\0", next);
		}
		const prepared = fs.readFileSync(next);
		fs.writeFileSync(partial, prepared);
		if (excluded.length) await gitIn([...args, "reset", "--quiet", ...pathspec], excluded.join("\0") + "\0", partial);
		const allowed = new Set(selected.flatMap(names));
		const actual = await gitOut([...args, "diff", "--cached", "--no-renames", "--name-only", "-z"], {indexFile: partial});
		if (!actual && !merge) throw fail(400, "所选文件与当前提交相同，没有可提交的修改");
		if (actual.split("\0").some(path => path && !allowed.has(path))) throw fail(409, "提交将包含未选择的文件，请刷新后重试");
		// create_new takes Git's normal index lock. Recheck after preparation so a
		// concurrent edit cannot be replaced with the earlier snapshot.
		try {fs.writeFileSync(lock, prepared);}
		catch {throw fail(409, "无法锁定暂存区，请检查是否有其他 Git 操作正在进行");}
		locked = true;
		await guarded(root, body.version);
		const hooks = await guardCommitHooks(root, dir, partial, temporary);
		await gitIn([...args, ...hooks, "commit", "-F", "-"], message, partial);
		if (!body.stagedOnly && working.length) {
			fs.renameSync(lock, index);
			locked = false;
		}
		return {hash: (await gitOut([...args, "rev-parse", "HEAD"])).trim()};
	} finally {
		if (locked) fs.rmSync(lock);
		for (const file of temporary) fs.rmSync(file);
		for (const path of [next, partial]) {
			fs.rmSync(path + ".lock");
			fs.rmSync(path);
		}
		fs.rmSync(dir, {recursive: true, force: true});
	}
}

export async function discardFile(repoPath: string, body: {path: string; version: string}, worktreePath?: string) {
	if (typeof body?.path !== "string") throw fail(400, "请选择一个文件");
	const root = await rootOf(repoPath, worktreePath);
	const {value: {files}, untracked, merge, submodules} = await guarded(root, body.version);
	if (merge) throw fail(400, "请先完成或中止合并");
	const file = files.find(item => item.path === body.path);
	if (!file) throw fail(400, "只能放弃文件列表中的单个文件");
	validatePaths(root, files, [file], submodules);
	const paths = names(file);
	const ignored = await gitOut(["-C", root, "check-ignore", "--no-index", "--", ...paths.map(name => "./" + name)], {okExit1: true});
	if (ignored) throw fail(400, "不能放弃被 Git 忽略的文件");
	const args = ["--literal-pathspecs", "-C", root];
	if (file.status === "A") {
		if (untracked.has(file.path)) await gitOut([...args, "clean", "-f", "--", file.path]);
		else await gitOut([...args, "rm", "-f", "--", file.path]);
	} else {
		await gitOut([...args, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...paths]);
	}
	return {path: file.path};
}
