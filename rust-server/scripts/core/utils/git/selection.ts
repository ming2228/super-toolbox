import {parseSubmodule, submoduleBlock, type Submodule} from "../../../../../shared/gitSubmodule.js";
import {childState, checkChild, restoreSubmodules, submoduleDiff} from "./submodule.js";
import fs, {workspaceStatus, Buffer, createHash, type Stats} from "../../../storage/git.js";
import type {GitFileChange} from "./parse.js";
import {assertRepoFilePath} from "./paths.js";
import {commitMessage, gitIn, gitOut, readWorkingDiff, resolveWorktree} from "./read.js";

type FileChange = GitFileChange & {staged: boolean; unstaged: boolean; submodule?: Submodule};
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
function listing(root: string, mode: "browse" | "scope" | "poll", paths?: string[]) {
	try {return workspaceStatus(root, mode, paths);}
	catch (e) {
		const message = (e as Error).message;
		throw fail(message.startsWith("工作区过大") ? 413 : 400, message);
	}
}

async function status(root: string, supplied?: string, scoped = false) {
	const raw = supplied ?? await gitOut(["--no-optional-locks", "-C", root, "status", "--porcelain=v2", "--branch",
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
		if (!scoped && changes.size >= maxChanges) throw fail(413, "工作区过大，变更超过 2000 项，请检查 .gitignore 或分批处理");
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
		const link = parseSubmodule(fields);
		if (link) submodules.add(path);
		const status = xy.includes("R") ? "R" : /[AC]/.test(xy) ? "A" : xy.includes("D") ? "D" : "M";
		const file: FileChange = {path, status, staged: xy[0] !== ".", unstaged: xy[1] !== "."};
		if (link) file.submodule = link;
		if (status === "R") file.oldPath = source;
		changes.set(path, file);
	}
	return {branch, head, files: [...changes.values()], raw, conflicts, untracked, submodules};
}

async function refDigests(root: string, head = "", branch: string | null = null) {
	const refs = await gitOut(["-C", root, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)%00%(symref)",
		"refs/heads", "refs/remotes", "refs/tags", "refs/stash"]);
	// Dropping a non-top entry leaves refs/stash unchanged.
	const branches = refs.replace(/^refs\/stash\0[^\n]*\n?/m, "");
	const stash = branches === refs ? "" : await gitOut(["-C", root, "stash", "list", "--format=%H"]);
	const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	return {refs: digest([head, branch, branches]), stash: digest(stash)};
}

// Polling only needs a change signal. Keep the content-based snapshot below
// for commit/discard guards, where metadata alone would not be sufficient.
export async function readRevision(repoPath: string, worktreePath?: string, large = false) {
	const root = worktreePath && worktreePath !== repoPath ? await rootOf(repoPath, worktreePath) : repoPath;
	const poll = large ? listing(root, "poll") : undefined;
	const state = await status(root, poll?.raw);
	const refs = large ? await refDigests(root) : await refDigests(root, state.head, state.branch);
	const metadata = state.files.filter(file => file.unstaged && file.status !== "D").map(file => {
		const stat = fileStat(root, file.path.replace(/\/$/, ""));
		return stat && [stat.size, stat.mtime, stat.executable];
	});
	for (const file of state.files) {
		if (file.submodule?.head && fileStat(root,file.path)?.isDirectory()) {
			const child = await childState(root,file.path);
			metadata.push(child && [child.current]);
		}
	}
	const records = state.raw.replace(/^(?:# [^\0]*\0)+/, "");
	const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	return {
		...refs,
		worktree: poll?.digest ?? digest([records, metadata])
	};
}

async function snapshot(root: string, scope?: string[], expected?: string, initial?: Awaited<ReturnType<typeof status>>, previews?: Map<string,string>) {
	if (scope && (scope.length > maxChanges || scope.some(p => typeof p !== "string"))) throw fail(413, "请分批选择，每次最多 2000 个文件");
	const filtered = scope && listing(root, "scope", scope);
	if (expected && expected !== "list:" + filtered?.digest) throw fail(409, "工作区列表已变化，请刷新后重试");
	const state = initial ?? await status(root, filtered?.raw, !!scope);
	const selected = scope && new Set(scope);
	if (selected && (selected.size !== scope?.length || state.files.filter(f => selected.has(f.path)).length !== selected.size))
		throw fail(409, "选择的文件已变化，请刷新后重试");
	const gitDir = (await gitOut(["-C", root, "rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
	const mergePath = fs.join(gitDir, "MERGE_HEAD");
	const merge = fs.existsSync(mergePath) ? fs.readFileSync(mergePath, "utf8") : "";
	const hash = createHash("sha256").update(JSON.stringify([root, state.raw, merge]));
	if (filtered) hash.update(JSON.stringify([filtered.digest, scope]));
	// Hash raw bytes in Git without writing objects, following symlinks or loading
	// large binaries into QuickJS. Keep argument batches below the Windows limit.
	// Check the entire byte budget before reading any file content. Include staged
	// files because Git filters can hide raw changes from the index.
	const pending: {name: string; stat?: Stats; link?: Submodule}[] = [];
	let bytes = 0;
	for (const file of state.files) {
		if (selected && !selected.has(file.path)) continue;
		for (const name of names(file)) {
			if (name.endsWith("/")) continue;
			const stat = fileStat(root, name);
			if (stat?.isFile()) bytes += stat.size;
			if (bytes > maxBytes) throw fail(413, "工作区过大，待检查的文件超过 256 MiB，请检查 .gitignore 或分批处理");
			pending.push({name, stat, link:file.submodule});
		}
	}
	function checkPreview(name: string, value: string) {
		if (previews?.has(name) && previews.get(name) !== value) throw fail(409, "预览后文件内容已变化，请刷新并重新检查");
	}
	let batch: string[] = [];
	let length = 0;
	async function flush() {
		if (batch.length) {
			const ids = await gitOut(["-C", root, "hash-object", "--no-filters", "--", ...batch]);
			hash.update(ids);
			if (previews?.size) {
				const values = ids.trim().split(/\r?\n/);
				batch.forEach((name,i) => checkPreview(name, values[i]));
			}
		}
		batch = [];
		length = 0;
	}
	for (const {name, stat, link} of pending) {
		if (link?.head && stat?.isDirectory() && !stat.isSymbolicLink()) {
			// Porcelain only records that the child moved, not its current commit.
			link.current = (await childState(root,name))?.current ?? null;
			checkPreview(name, link.current ?? "-");
			hash.update(JSON.stringify([name,link.current]));
		} else if (stat?.isFile()) {
			if (length + name.length > 12000) await flush();
			batch.push(name);
			length += name.length + 3;
			hash.update(stat.executable ? "x" : "f");
		} else if (stat?.isSymbolicLink()) {
			const link = JSON.stringify(["link", fs.readlinkSync(fs.join(root, name))]);
			checkPreview(name, createHash("sha256").update(link).digest("hex"));
			hash.update(link);
		} else {
			checkPreview(name, stat ? "d" : "-");
			hash.update(stat ? "d" : "-");
		}
	}
	await flush();
	const version = (scope ? "scope:" : "") + hash.digest("hex");
	const {branch, head, files} = state;
	return {value: {branch, head, files, version, untrackedCount: state.untracked.size, conflicts: state.conflicts}, gitDir, merge, conflicts: state.conflicts,
		untracked: state.untracked, submodules: state.submodules};
}

export async function readSelection(repoPath: string, worktreePath?: string) {
	return (await snapshot(await rootOf(repoPath, worktreePath))).value;
}

// Listing IDs describe status only. They cannot authorize a write.
export async function browseSelection(repoPath: string, worktreePath?: string) {
	const root = await rootOf(repoPath, worktreePath);
	const {raw, digest, large} = listing(root, "browse");
	const light = async () => ({large: true, version: "list:" + digest, revision:{...await refDigests(root), worktree:digest}});
	if (large) return light();
	const state = await status(root, raw);
	try {return (await snapshot(root, undefined, undefined, state)).value;}
	catch (e) {
		if ((e as {statusCode?: number}).statusCode !== 413) throw e;
		return {...await light(), raw};
	}
}

export async function prepareSelection(repoPath: string, input: {paths: string[]; version: string; previews?: [string,string][]}, worktreePath?: string) {
	if (!Array.isArray(input?.paths) || typeof input.version !== "string" || !input.version.startsWith("list:"))
		throw fail(400, "请先读取工作区列表");
	if (input.previews && (!Array.isArray(input.previews) || input.previews.length > maxChanges || input.previews.some(item =>
		!Array.isArray(item) || item.length !== 2 || item.some(v => typeof v !== "string")))) throw fail(400, "预览版本无效");
	const state = await snapshot(await rootOf(repoPath, worktreePath), input.paths, input.version, undefined, new Map(input.previews));
	return {version: state.value.version};
}

async function guarded(root: string, version: string, paths: string[]) {
	if (typeof version !== "string" || !version) throw fail(400, "请先加载文件列表");
	if (version.startsWith("list:")) throw fail(409, "请先校验所选文件");
	const state = await snapshot(root, version.startsWith("scope:") ? paths : undefined);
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
		if (submodules.has(file.path)) {
			if (!file.submodule || file.oldPath || sources.has(file.path) || !fileStat(root,file.path)?.isDirectory())
				throw fail(400, "子模块路径已变化，无法安全操作");
			continue;
		}
		if (sources.has(file.path)) throw fail(400, "该路径也是重命名的源文件，请先处理重命名");
		for (const name of names(file)) {
			const stat = fileStat(root, name);
			if (stat && !stat.isFile() && !stat.isSymbolicLink()) throw fail(400, "不支持操作目录、子模块或特殊文件");
			if (name === file.oldPath && (stat || paths.has(name))) throw fail(400, "重命名前的路径已有文件，请先处理该文件");
		}
	}
}

export async function readSelectionDiff(repoPath: string, path: string, stagedOnly: boolean, worktreePath?: string, oldPath?: string, preview = false) {
	const root = await rootOf(repoPath, worktreePath);
	const paths = oldPath ? [assertRepoFilePath(oldPath), assertRepoFilePath(path)] : [assertRepoFilePath(path)];
	// Restrict status to the literal path(s), including both sides of a rename.
	const raw = await gitOut(["--no-optional-locks", "--literal-pathspecs", "-C", root, "status", "--porcelain=v2",
		"--renames", "--ignore-submodules=none", "--untracked-files=all", "-z", "--", ...paths]);
	const {files, untracked, submodules} = await status(root, raw, true);
	const file = files.find(item => item.path === path);
	if (!file) throw fail(409, "文件状态已变化，请刷新后重试");
	if (file.submodule && !file.submodule.head) return submoduleBlock(file.submodule);
	validatePaths(root, files, [file], submodules);
	if (file.submodule) return submoduleDiff(root,path,file.submodule,stagedOnly,preview);
	const stat = fileStat(root, path);
	if (!stagedOnly && (stat?.size ?? 0) > 2 * 1024 * 1024) return "文件超过 2 MiB，已跳过差异预览";
	async function fingerprint() {
		if (stat?.isFile()) return (await gitOut(["-C", root, "hash-object", "--no-filters", "--", path])).trim();
		if (stat?.isSymbolicLink()) return createHash("sha256").update(JSON.stringify(["link", fs.readlinkSync(fs.join(root, path))])).digest("hex");
		return "-";
	}
	const before = preview && !stagedOnly ? await fingerprint() : undefined;
	const text = await diffText(root, path, stagedOnly, file, untracked);
	if (before && before !== await fingerprint()) throw fail(409, "预览期间文件内容已变化，请刷新");
	return before ? {text, fingerprint: before} : text;
}

async function diffText(root: string, path: string, stagedOnly: boolean, file: FileChange, untracked: Set<string>) {
	const args = ["--literal-pathspecs", "-c", "core.quotepath=false", "-C", root, "diff",
		"-M", "--no-color", "--no-ext-diff", "--no-textconv"];
	if (stagedOnly) return gitOut([...args, "--cached", "--", ...names(file)]);
	if (!file.staged || !untracked.has(path)) return readWorkingDiff(root, path, root, file);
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
	const {value: {files}, gitDir, merge, submodules} = await guarded(root, body.version, body.paths);
	const requested = new Set(body.paths);
	const selected = files.filter(file => requested.has(file.path));
	if (selected.length !== body.paths.length || (!selected.length && !merge)) throw fail(400, "请选择有效且不重复的文件");
	if (body.stagedOnly && selected.some(file => !file.staged)) throw fail(400, "只能选择已暂存的文件");
	const excluded = files.filter(file => file.staged && !requested.has(file.path)).flatMap(names);
	if (merge && !body.stagedOnly) throw fail(400, "合并提交只能使用已暂存的解决结果");
	if (merge && excluded.length) throw fail(400, "合并提交必须包含所有已暂存文件");
	validatePaths(root, files, selected, submodules);
	for (const file of selected) {
		if (!file.submodule) continue;
		await checkChild(root,file.path,file.submodule);
		if ((body.stagedOnly ? file.submodule.index : file.submodule.current) === file.submodule.head)
			throw fail(400, "子模块所选版本与父仓库记录相同");
	}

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
		await guarded(root, body.version, body.paths);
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

// Keep literal arguments below the Windows command line limit, including quoted paths.
function* pathBatches(paths: string[]) {
	let batch: string[] = [];
	let size = 0;
	for (const path of paths) {
		if (batch.length && size + path.length > 12000) {
			yield batch;
			batch = [];
			size = 0;
		}
		batch.push(path);
		size += path.length + 5;
	}
	if (batch.length) yield batch;
}

export async function discardFiles(repoPath: string, body: {paths: string[]; version: string}, worktreePath?: string) {
	const {paths,version} = body;
	if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== "string" || !path) ||
		new Set(paths).size !== paths.length) throw fail(400, "请选择有效且不重复的文件");
	if (paths.length > maxChanges) throw fail(413, "单次最多放弃 2000 项修改");
	const root = await rootOf(repoPath,worktreePath);
	const recheck = () => guarded(root,version,paths);
	const {value:{files},gitDir,untracked,merge,submodules} = await recheck();
	if (merge) throw fail(400, "请先完成或中止合并");
	if (fs.existsSync(fs.join(gitDir,"index.lock"))) throw fail(409, "暂存区已锁定，请稍后重试");
	const requested = new Set(paths);
	const selected = files.filter(file => requested.has(file.path));
	if (selected.length !== paths.length) throw fail(400, "只能放弃当前修改列表中的项目");
	validatePaths(root, files, selected, submodules);

	// One snapshot for the whole selection. Reject unsafe paths before changing any item.
	const links = new Map<string,Submodule>();
	const clean: string[] = [], remove: string[] = [], restore: string[] = [];
	for (const file of selected) {
		if (file.submodule) {
			await checkChild(root,file.path,file.submodule);
			links.set(file.path,file.submodule);
		} else if (file.status === "A") {
			(untracked.has(file.path) ? clean : remove).push(file.path);
		} else restore.push(...names(file));
	}
	for (const batch of pathBatches([...clean,...remove,...restore])) {
		const ignored = await gitOut(["-C",root,"check-ignore","--no-index","--",...batch.map(name => "./"+name)],{okExit1:true});
		if (ignored) throw fail(400, "不能放弃被 Git 忽略的文件");
	}
	if (!links.size && paths.length > 1) await recheck();
	const args = ["--literal-pathspecs","-C",root];
	try {
		if (links.size) await restoreSubmodules(root,gitDir,links,recheck);
		for (const batch of pathBatches(clean)) await gitOut([...args,"clean","-f","--",...batch]);
		for (const batch of pathBatches(remove)) await gitOut([...args,"rm","-f","--",...batch]);
		if (restore.length) {
			const cmd = [...args,"restore","--source=HEAD","--staged","--worktree"];
			if (restore.length <= 2) await gitOut([...cmd,"--",...restore]);
			else await gitIn([...cmd,"--pathspec-from-file=-","--pathspec-file-nul"],restore.join("\0")+"\0");
		}
	} catch (error) {
		if (paths.length === 1) throw error;
		throw fail((error as {statusCode?:number}).statusCode ?? 400,
			"批量放弃已中止，部分项目可能已处理，请核对刷新后的列表。"+(error as Error).message);
	}
}
