import fs from "fs";
import path from "path";
import {execFile, spawn} from "node:child_process";
import {promisify} from "node:util";
import git from "isomorphic-git";
import {createTwoFilesPatch} from "diff";
import {detectDriver} from "./driver.js";
import {assertRepoFilePath} from "./paths.js";
import {parseGitLog, parseNameStatus, parseStatusPorcelain, parseWorktreeList, type GitFileChange} from "./parse.js";
import {layoutCommitGraph, type GraphCommit} from "./graph.js";
import {redactGitText} from "./redact.js";

const execFileAsync = promisify(execFile);
export const LOG_PAGE_SIZE = 200;

export type GitOverview = {
	degraded: boolean;
	worktrees: {path: string; branch: string | null; detached: boolean; shortHash: string}[];
};

export type GitLogPage = {commits: GraphCommit[]; hasMore: boolean};

export type GitBranchList = {
	current: string | null;
	head?: string;
	detached: boolean;
	branches: string[];
	merge?: {conflicts: string[]};
	revert?: {commit: string; conflicts: string[]; empty?: boolean};
};
export type GitMergeResult = GitBranchList & {status: "merged" | "conflicts"};
export type GitRevertResult = GitBranchList & {status: "reverted" | "conflicts"};
export type RevertGuard = {branch: string; head: string; commit?: string};
export type ResetMode = "soft" | "mixed" | "hard";

function fail(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function assertSkip(skip: number): void {
	if (!Number.isInteger(skip) || skip < 0) throw fail(400, "skip 不合法");
}

const COMMIT_HASH_RE = /^[0-9a-f]{7,64}$/i;

function assertCommitHash(hash: string): void {
	if (!COMMIT_HASH_RE.test(hash)) throw fail(400, "提交哈希不合法");
}

function isEmptyRepoStderr(stderr: string): boolean {
	return (
		/does not have any commits yet/i.test(stderr) ||
		/unknown revision/i.test(stderr) ||
		/Needed a single revision/i.test(stderr)
	);
}

async function gitOut(args: string[], opts?: {emptyRepoOk?: boolean; okExit1?: boolean}): Promise<string> {
	try {
		const {stdout} = await execFileAsync("git", args, {timeout: 20000, windowsHide: true, maxBuffer: 20 * 1024 * 1024});
		return stdout;
	} catch (err) {
		const execErr = err as {stderr?: string; stdout?: string; code?: number | string};
		if (opts?.okExit1 && execErr.code === 1) return String(execErr.stdout ?? "");
		const stderr = redactGitText(String(execErr.stderr ?? (err as Error).message ?? ""));
		if (opts?.emptyRepoOk && isEmptyRepoStderr(stderr)) return "";
		throw fail(400, stderr.trim() || "Git 命令失败");
	}
}

function gitIn(args: string[], input: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {windowsHide: true, stdio: ["pipe", "pipe", "pipe"]});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			child.kill();
			finish(() => reject(fail(400, "Git 命令超时")));
		}, 20000);
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.stdin.on("error", () => {});
		child.on("error", (err) => finish(() => reject(fail(400, err.message))));
		child.on("close", (code) => {
			finish(() => {
				if (code === 0) resolve(stdout);
				else {
					const text = redactGitText(stderr).trim();
					if (/tell me who you are|user\.email|user\.name/i.test(text)) {
						reject(fail(400, "请先在该仓库配置 Git 用户名和邮箱"));
						return;
					}
					reject(fail(400, text || "Git 命令失败"));
				}
			});
		});
		child.stdin.end(input);
	});
}

function commitMessage(title: string, description: string): string {
	const subject = title.trim();
	if (!subject) throw fail(400, "标题不能为空");
	if (/[\0\r\n]/.test(subject)) throw fail(400, "标题只能是一行");
	const body = description.replace(/\r\n/g, "\n").trim();
	if (body.includes("\0")) throw fail(400, "描述不合法");
	return body ? `${subject}\n\n${body}\n` : `${subject}\n`;
}

async function commonDir(dir: string): Promise<string> {
	const raw = (await gitOut(["-C", dir, "rev-parse", "--git-common-dir"])).trim();
	return path.resolve(dir, raw);
}

export async function resolveWorktree(repoPath: string, worktreePath?: string): Promise<string> {
	const requested = path.resolve(worktreePath ?? repoPath);
	const [repoCommon, requestedCommon] = await Promise.all([commonDir(repoPath), commonDir(requested)]);
	if (fs.realpathSync.native(repoCommon) !== fs.realpathSync.native(requestedCommon)) {
		throw fail(400, "worktree 不属于该仓库");
	}
	return requested;
}

function pageOf(rows: ReturnType<typeof parseGitLog>): GitLogPage {
	const hasMore = rows.length > LOG_PAGE_SIZE;
	return {commits: layoutCommitGraph(rows.slice(0, LOG_PAGE_SIZE)), hasMore};
}

async function systemLog(worktree: string, all: boolean, skip: number): Promise<GitLogPage> {
	const args = [
		"-C", worktree, "log", "-n", String(LOG_PAGE_SIZE + 1), `--skip=${skip}`, "--date=iso-strict",
		"--pretty=format:%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1f%b%x1e",
		all ? "--all" : "HEAD"
	];
	const out = await gitOut(args, {emptyRepoOk: true});
	if (!out.trim()) return {commits: [], hasMore: false};
	return pageOf(parseGitLog(out));
}

async function systemOverview(repoPath: string): Promise<GitOverview> {
	const list = parseWorktreeList(await gitOut(["-C", repoPath, "worktree", "list", "--porcelain"]));
	const worktrees = [];
	const registeredPath = fs.realpathSync.native(repoPath);
	let registeredDescribed = false;
	for (const item of list) {
		const isRegistered = fs.existsSync(item.path) && fs.realpathSync.native(item.path) === registeredPath;
		try {
			const shortHash = (await gitOut(["-C", item.path, "rev-parse", "--short", "HEAD"], {emptyRepoOk: true})).trim();
			if (!shortHash) {
				worktrees.push({path: item.path, branch: null, detached: true, shortHash: ""});
			} else {
				worktrees.push({path: item.path, branch: item.branch, detached: item.detached, shortHash});
			}
			if (isRegistered) registeredDescribed = true;
		} catch (err) {
			if (isRegistered) throw err;
		}
	}
	if (!registeredDescribed) throw fail(400, "无法读取注册仓库的 worktree");
	return {degraded: false, worktrees};
}

async function blobText(dir: string, oid: string | null, filepath: string): Promise<string> {
	if (!oid) return "";
	try {
		const {blob} = await git.readBlob({fs, dir, oid, filepath});
		return Buffer.from(blob).toString("utf8");
	} catch {
		return "";
	}
}

async function isoFiles(dir: string, hash: string): Promise<GitFileChange[]> {
	const commit = await git.readCommit({fs, dir, oid: hash});
	const parent = commit.commit.parent[0] ?? null;
	const files: GitFileChange[] = [];
	if (!parent) {
		await git.walk({
			fs,
			dir,
			trees: [git.TREE({ref: hash})],
			map: async (filepath, [entry]) => {
				if (!entry || filepath === "." || (await entry.type()) === "tree") return;
				files.push({path: filepath, status: "A"});
			}
		});
		return files;
	}
	await git.walk({
		fs,
		dir,
		trees: [git.TREE({ref: parent}), git.TREE({ref: hash})],
		map: async (filepath, [before, after]) => {
			if (!before && !after) return;
			if ((await before?.type()) === "tree" || (await after?.type()) === "tree") return;
			const a = await before?.oid();
			const b = await after?.oid();
			if (a === b) return;
			const status = !before ? "A" : !after ? "D" : "M";
			files.push({path: filepath, status});
		}
	});
	return files.filter((file) => file.path !== ".");
}

async function isoLog(dir: string, all: boolean, skip: number): Promise<GitLogPage> {
	const depth = skip + LOG_PAGE_SIZE + 1;
	const refs: string[] = [];
	if (all) {
		refs.push(...(await git.listBranches({fs, dir})));
		try {
			for (const name of await git.listBranches({fs, dir, remote: "origin"})) refs.push(`origin/${name}`);
		} catch {
			/* 没有 origin */
		}
	} else {
		const current = await git.currentBranch({fs, dir, test: true});
		refs.push(current ?? "HEAD");
	}
	const byOid = new Map<string, {oid: string; message: string; parent: string[]; name: string; timestamp: number}>();
	for (const ref of refs) {
		let commits: Awaited<ReturnType<typeof git.log>> = [];
		try {
			commits = await git.log({fs, dir, ref, depth});
		} catch {
			continue;
		}
		for (const item of commits) {
			if (!byOid.has(item.oid)) {
				byOid.set(item.oid, {
					oid: item.oid,
					message: item.commit.message,
					parent: item.commit.parent,
					name: item.commit.author.name,
					timestamp: item.commit.author.timestamp
				});
			}
		}
	}
	const ordered = [...byOid.values()].sort((a, b) => b.timestamp - a.timestamp);
	const slice = ordered.slice(skip, skip + LOG_PAGE_SIZE + 1);
	const rows = slice.map((item) => {
		const normalized = item.message.replace(/\r\n/g, "\n");
		const splitAt = normalized.indexOf("\n");
		return {
			hash: item.oid,
			parents: item.parent,
			author: item.name,
			date: new Date(item.timestamp * 1000).toISOString(),
			subject: splitAt === -1 ? normalized : normalized.slice(0, splitAt),
			body: splitAt === -1 ? "" : normalized.slice(splitAt + 1).trim(),
			refs: []
		};
	});
	return pageOf(rows);
}

export async function readOverview(repoPath: string): Promise<GitOverview> {
	if ((await detectDriver()) === "isomorphic") {
		const branch = await git.currentBranch({fs, dir: repoPath, test: true});
		const head = await git.resolveRef({fs, dir: repoPath, ref: "HEAD"});
		return {
			degraded: true,
			worktrees: [{path: repoPath, branch: branch ?? null, detached: !branch, shortHash: head.slice(0, 7)}]
		};
	}
	return systemOverview(repoPath);
}

export async function readLog(repoPath: string, opts: {worktreePath?: string; all: boolean; skip: number}): Promise<GitLogPage> {
	assertSkip(opts.skip);
	if ((await detectDriver()) === "isomorphic") return isoLog(repoPath, opts.all, opts.skip);
	const worktree = await resolveWorktree(repoPath, opts.worktreePath);
	return systemLog(worktree, opts.all, opts.skip);
}

export async function readCommitFiles(repoPath: string, hash: string, worktreePath?: string): Promise<GitFileChange[]> {
	assertCommitHash(hash);
	if ((await detectDriver()) === "isomorphic") return isoFiles(repoPath, hash);
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const text = await gitOut([
		"-C", worktree, "diff-tree", "--root", "-m", "--first-parent",
		"--diff-merges=first-parent", "--no-commit-id", "--name-status", "-z", "-r", "-M", hash
	]);
	return parseNameStatus(text);
}

function assertBranchName(name: string): void {
	if (!name || name.startsWith("-") || name.includes("..") || /[\0\s~^:?*\[\\]/.test(name) || name.endsWith("/") || name.endsWith(".lock")) {
		throw fail(400, "分支名不合法");
	}
}

function needsSystemGit(): never {
	throw fail(400, "查看未提交修改和切换分支需要本机 Git");
}

async function systemBranches(worktree: string): Promise<GitBranchList> {
	const current = (await gitOut(["-C", worktree, "branch", "--show-current"], {emptyRepoOk: true})).trim();
	const names = (await gitOut(["-C", worktree, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], {emptyRepoOk: true}))
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const result: GitBranchList = {current: current || null, detached: current.length === 0, branches: names};
	const merge = await mergeState(worktree);
	if (merge) result.merge = merge;
	result.head = (await gitOut(["-C", worktree, "rev-parse", "--verify", "HEAD"], {emptyRepoOk: true})).trim();
	const revertHead = await operationFile(worktree, "REVERT_HEAD");
	if (fs.existsSync(revertHead)) {
		result.revert = {commit: fs.readFileSync(revertHead, "utf8").trim(), conflicts: await unmergedPaths(worktree)};
		if (!result.revert.conflicts.length && !(await gitOut(["-C", worktree, "diff", "--cached", "--name-only", "-z"])).length) result.revert.empty = true;
	}
	return result;
}

async function operationFile(worktree: string, name: string): Promise<string> {
	return path.resolve(worktree, (await gitOut(["-C", worktree, "rev-parse", "--git-path", name])).trim());
}

async function assertNoOperation(worktree: string): Promise<void> {
	for (const name of ["MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
		if (fs.existsSync(await operationFile(worktree, name))) throw fail(400, "已有进行中的合并、撤销或变基操作，请先完成或中止");
	}
}

async function mergeState(worktree: string): Promise<GitBranchList["merge"]> {
	const mergeHead = (await gitOut(["-C", worktree, "rev-parse", "--git-path", "MERGE_HEAD"])).trim();
	if (!fs.existsSync(path.resolve(worktree, mergeHead))) return undefined;
	return {conflicts: await unmergedPaths(worktree)};
}

async function unmergedPaths(worktree: string): Promise<string[]> {
	return (await gitOut(["-C", worktree, "diff", "--name-only", "--diff-filter=U", "-z"]))
		.split("\0").filter(Boolean);
}

export async function readBranches(repoPath: string, worktreePath?: string): Promise<GitBranchList> {
	if ((await detectDriver()) === "isomorphic") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	return systemBranches(worktree);
}

export async function readWorkingFiles(repoPath: string, worktreePath?: string): Promise<GitFileChange[]> {
	if ((await detectDriver()) === "isomorphic") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const text = await gitOut(["-C", worktree, "status", "--porcelain=v1", "-z", "--untracked-files=all"]);
	return parseStatusPorcelain(text);
}

function worktreeFile(worktree: string, filePath: string): string {
	const abs = path.resolve(worktree, filePath);
	const relative = path.relative(worktree, abs);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw fail(400, "路径不合法");
	return abs;
}

export async function readWorkingDiff(repoPath: string, filePath: string, worktreePath?: string): Promise<string> {
	const safe = assertRepoFilePath(filePath);
	if ((await detectDriver()) === "isomorphic") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const abs = worktreeFile(worktree, safe);
	// A lexical path check does not protect against symlinked parent directories.
	let existingParent = path.dirname(abs);
	while (!fs.existsSync(existingParent)) existingParent = path.dirname(existingParent);
	const parentRelative = path.relative(fs.realpathSync.native(worktree), fs.realpathSync.native(existingParent));
	if (parentRelative === ".." || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) {
		throw fail(400, "路径不合法");
	}
	const renamed = (await readWorkingFiles(repoPath, worktreePath)).find((file) => file.path === safe && file.oldPath);
	const paths = renamed?.oldPath ? [renamed.oldPath, safe] : [safe];
	let diff = "";
	try {
		diff = await gitOut(
			["-C", worktree, "diff", "-M", "--no-ext-diff", "--unified=3", "HEAD", "--", ...paths],
			{okExit1: true}
		);
	} catch (err) {
		const message = (err as Error).message;
		if (!/bad revision|unknown revision|does not have any commits yet|Needed a single revision/i.test(message)) throw err;
	}
	if (diff.trim()) return diff;
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(abs);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return diff;
		throw err;
	}
	if (stat.isSymbolicLink()) {
		return createTwoFilesPatch("/dev/null", safe, "", fs.readlinkSync(abs), "", "", {context: 3});
	}
	if (!stat.isFile()) throw fail(400, "路径不是普通文件");
	const buf = fs.readFileSync(abs);
	if (buf.includes(0)) return `Binary file ${safe}\n`;
	return createTwoFilesPatch("/dev/null", safe, "", buf.toString("utf8"), "", "", {context: 3});
}

export async function commitWorkingChanges(
	repoPath: string,
	title: string,
	description: string,
	worktreePath?: string
): Promise<{hash: string}> {
	if ((await detectDriver()) === "isomorphic") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const message = commitMessage(title, description);
	if (fs.existsSync(await operationFile(worktree, "REVERT_HEAD"))) throw fail(400, "撤销尚未完成，请使用继续撤销提交");
	const merge = await mergeState(worktree);
	if ((await unmergedPaths(worktree)).length) throw fail(400, "存在未解决的合并冲突，请先解决并暂存冲突文件，或中止合并");
	const files = await readWorkingFiles(repoPath, worktreePath);
	if (files.length === 0 && !merge) throw fail(400, "没有可提交的修改");
	await gitOut(["-C", worktree, "add", "-A"]);
	await gitIn(["-C", worktree, "commit", "-F", "-"], message);
	const hash = (await gitOut(["-C", worktree, "rev-parse", "HEAD"])).trim();
	return {hash};
}

export async function switchBranch(repoPath: string, branch: string, worktreePath?: string): Promise<GitBranchList> {
	assertBranchName(branch);
	if ((await detectDriver()) === "isomorphic") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const listed = await systemBranches(worktree);
	if (!listed.branches.includes(branch)) throw fail(400, "分支不存在");
	if (listed.current === branch) return listed;
	await assertNoOperation(worktree);
	await gitOut(["-C", worktree, "switch", "--", branch]);
	return systemBranches(worktree);
}

export async function mergeBranch(
	repoPath: string, branch: string, targetBranch: string, worktreePath?: string
): Promise<GitMergeResult> {
	assertBranchName(branch);
	assertBranchName(targetBranch);
	if ((await detectDriver()) === "isomorphic") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const listed = await systemBranches(worktree);
	if (!listed.current || listed.current !== targetBranch) throw fail(400, "当前分支已变化，请刷新后重新确认合并方向");
	await assertNoOperation(worktree);
	if (branch === listed.current) throw fail(400, "不能合并分支自身");
	if (!listed.branches.includes(branch)) throw fail(400, "分支不存在");
	if ((await readWorkingFiles(repoPath, worktreePath)).length) {
		throw fail(400, "存在未提交修改，请先提交或暂存到 Stash 后再合并");
	}
	try {
		await gitOut(["-C", worktree, "merge", "--no-edit", "--no-autostash", "--no-squash", "--commit", "--", `refs/heads/${branch}`]);
	} catch (err) {
		const state = await systemBranches(worktree);
		if (state.merge?.conflicts.length) return {...state, status: "conflicts"};
		throw err;
	}
	return {...await systemBranches(worktree), status: "merged"};
}

export async function abortMerge(repoPath: string, targetBranch: string, worktreePath?: string): Promise<GitBranchList> {
	assertBranchName(targetBranch);
	if ((await detectDriver()) === "isomorphic") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const state = await systemBranches(worktree);
	if (state.current !== targetBranch) throw fail(400, "当前分支已变化，请刷新后重试");
	if (!state.merge) throw fail(400, "当前没有进行中的合并");
	await gitOut(["-C", worktree, "merge", "--abort"]);
	return systemBranches(worktree);
}

export async function readCommitPatch(repoPath: string, hash: string, worktreePath?: string): Promise<{text: string | null; base64: string}> {
	assertCommitHash(hash);
	if ((await detectDriver()) === "isomorphic") throw fail(400, "导出完整补丁需要本机 Git");
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const oid = (await gitOut(["-C", worktree, "rev-parse", "--verify", `${hash}^{commit}`])).trim();
	try {
		const {stdout} = await execFileAsync("git", ["-c", "core.quotepath=true", "-C", worktree, "show", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--root", "--format=", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "-M", "--diff-merges=first-parent", oid, "--"], {encoding: "buffer", timeout: 20000, windowsHide: true, maxBuffer: 20 * 1024 * 1024});
		let text: string | null = null;
		try {text = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(stdout);} catch { /* Keep original bytes for download. */ }
		return {text, base64: stdout.toString("base64")};
	} catch (err) {throw fail(400, redactGitText(String((err as {stderr?: Buffer}).stderr || (err as Error).message)));}
}

async function assertNoLocalPathCollision(hash: string, worktree: string) {
	// Read raw paths: the display parser intentionally omits some statuses (e.g. type changes).
	// Disable rename detection so both the old and new path are checked.
	const names = await gitOut(["-C", worktree, "diff-tree", "--root", "--no-commit-id", "--diff-merges=first-parent", "--no-renames", "--name-only", "-z", "-r", hash, "--"]);
	const candidates = new Set(names.split("\0").filter(Boolean));
	const tracked = new Set((await gitOut(["-C", worktree, "ls-files", "-z"])).split("\0").filter(Boolean));
	for (const name of candidates) {
		const parts = name.split("/");
		for (let count = 1; count <= parts.length; count++) {
			const relative = parts.slice(0, count).join("/");
			try {
				const stat = fs.lstatSync(path.join(worktree, relative));
				const isFilePath = count === parts.length;
				if (!tracked.has(relative) && (isFilePath || !stat.isDirectory())) throw fail(400, `撤销会覆盖本地文件 ${relative}，请先移走该文件（包含被 Git 忽略的文件）`);
			} catch (err) {if ((err as NodeJS.ErrnoException).code === "ENOENT") break; throw err;}
		}
	}
}

async function assertRevertGuard(worktree: string, guard: RevertGuard, continuing = false): Promise<GitBranchList> {
	if (!guard || typeof guard.branch !== "string" || typeof guard.head !== "string") throw fail(400, "当前分支和版本必填");
	assertBranchName(guard.branch);
	assertCommitHash(guard.head);
	const state = await systemBranches(worktree);
	if (!state.current || state.current !== guard.branch) throw fail(409, "当前分支已变化，请刷新后重试");
	if (state.head !== guard.head) throw fail(409, "当前提交已变化，请刷新后重试");
	if (continuing) {
		if (!state.revert) throw fail(409, "当前没有进行中的撤销");
		if (state.revert.commit !== guard.commit) throw fail(409, "撤销操作已变化，请刷新后重试");
	}
	return state;
}

export async function revertCommit(repoPath: string, hash: string, guard: RevertGuard, worktreePath?: string): Promise<GitRevertResult> {
	assertCommitHash(hash);
	if ((await detectDriver()) === "isomorphic") throw fail(400, "撤销提交需要本机 Git");
	const worktree = await resolveWorktree(repoPath, worktreePath);
	await assertRevertGuard(worktree, guard);
	await assertNoOperation(worktree);
	if ((await readWorkingFiles(repoPath, worktreePath)).length) throw fail(400, "存在未提交修改，请先提交后再撤销");
	const oid = (await gitOut(["-C", worktree, "rev-parse", "--verify", `${hash}^{commit}`])).trim();
	await assertNoLocalPathCollision(oid, worktree);
	const parents = (await gitOut(["-C", worktree, "rev-list", "--parents", "-n", "1", oid])).trim().split(/\s+/);
	// Fail before touching the worktree when no commit identity is configured.
	await gitOut(["-C", worktree, "var", "GIT_AUTHOR_IDENT"]);
	await gitOut(["-C", worktree, "var", "GIT_COMMITTER_IDENT"]);
	try {
		await gitOut(["-C", worktree, "revert", "--no-edit", "--no-rerere-autoupdate", ...(parents.length > 2 ? ["-m", "1"] : []), oid]);
	} catch (err) {
		const state = await systemBranches(worktree);
		if (state.revert) return {...state, status: "conflicts"};
		throw err;
	}
	return {...await systemBranches(worktree), status: "reverted"};
}

export async function continueRevert(repoPath: string, guard: RevertGuard, worktreePath?: string): Promise<GitBranchList> {
	if ((await detectDriver()) === "isomorphic") throw fail(400, "撤销提交需要本机 Git");
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const state = await assertRevertGuard(worktree, guard, true);
	if (state.revert!.conflicts.length) throw fail(400, "存在未解决的冲突，请先处理并保存");
	if (state.revert!.empty) throw fail(400, "解决结果与当前版本相同，没有需要撤销的改动，请中止此次撤销");
	if ((await gitOut(["-C", worktree, "diff", "--name-only", "-z"])).length) throw fail(400, "存在尚未保存并暂存的修改，请先处理后继续撤销");
	await gitOut(["-C", worktree, "revert", "--continue", "--no-edit"]);
	return systemBranches(worktree);
}

export async function abortRevert(repoPath: string, guard: RevertGuard, worktreePath?: string): Promise<GitBranchList> {
	if ((await detectDriver()) === "isomorphic") throw fail(400, "撤销提交需要本机 Git");
	const worktree = await resolveWorktree(repoPath, worktreePath);
	await assertRevertGuard(worktree, guard, true);
	await gitOut(["-C", worktree, "revert", "--abort"]);
	return systemBranches(worktree);
}

async function assertHardResetPaths(worktree: string, target: string) {
	// A valid worktree scope can be a subdirectory; Git reset still affects the repository root.
	worktree = (await gitOut(["-C", worktree, "rev-parse", "--show-toplevel"])).trim();
	const names = await gitOut(["-C", worktree, "ls-tree", "-rz", "--name-only", target]);
	const index = await gitOut(["-C", worktree, "ls-files", "-z"]);
	if (names.includes("\uFFFD") || index.includes("\uFFFD")) throw fail(400, "文件路径编码无法安全检查，不能执行 Hard 重置");
	const tracked = new Set(index.split("\0").filter(Boolean));
	for (const name of names.split("\0").filter(Boolean)) {
		const parts = name.split("/");
		for (let count = 1; count <= parts.length; count++) {
			const relative = parts.slice(0, count).join("/");
			let stat: fs.Stats;
			try {stat = fs.lstatSync(path.join(worktree, relative));}
			catch (err) {if ((err as NodeJS.ErrnoException).code === "ENOENT") break; throw err;}
			if (tracked.has(relative) && !stat.isDirectory()) {
				// Git replaces a tracked file/symlink before restoring descendants; never follow it.
				if (count < parts.length) break;
				continue;
			}
			if (stat.isDirectory()) {
				if (count < parts.length) continue;
				// No exclusions: include both ordinary and ignored untracked files in this directory.
				const others = await gitOut(["--literal-pathspecs", "-C", worktree, "ls-files", "--others", "-z", "--", relative]);
				if (!others.length) continue;
			}
			throw fail(400, `重置会覆盖本地文件 ${relative}，请先移走该文件（包含被 Git 忽略的文件）`);
		}
	}
}

export async function resetBranch(
	repoPath: string, hash: string, mode: ResetMode, guard: RevertGuard, discardChanges = false, worktreePath?: string
): Promise<GitBranchList> {
	assertCommitHash(hash);
	if (!["soft", "mixed", "hard"].includes(mode)) throw fail(400, "重置模式不合法");
	if (mode === "hard" && discardChanges !== true) throw fail(400, "请确认 Hard 重置会丢弃已跟踪文件的改动");
	if ((await detectDriver()) === "isomorphic") throw fail(400, "重置分支需要本机 Git");
	const worktree = await resolveWorktree(repoPath, worktreePath);
	await assertRevertGuard(worktree, guard);
	await assertNoOperation(worktree);
	if ((await unmergedPaths(worktree)).length) throw fail(400, "存在未解决的冲突，请先完成或中止当前操作");
	const oid = (await gitOut(["-C", worktree, "rev-parse", "--verify", `${hash}^{commit}`])).trim();
	if (mode === "hard") await assertHardResetPaths(worktree, oid);
	await gitOut(["-C", worktree, "reset", `--${mode}`, "--no-recurse-submodules", oid, "--"]);
	return systemBranches(worktree);
}

export async function readFileDiff(repoPath: string, hash: string, filePath: string, worktreePath?: string): Promise<string> {
	assertCommitHash(hash);
	const safe = assertRepoFilePath(filePath);
	if ((await detectDriver()) === "isomorphic") {
		const commit = await git.readCommit({fs, dir: repoPath, oid: hash});
		const parent = commit.commit.parent[0] ?? null;
		const before = await blobText(repoPath, parent, safe);
		const after = await blobText(repoPath, hash, safe);
		return createTwoFilesPatch(safe, safe, before, after, "", "", {context: 3});
	}
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const renamed = (await readCommitFiles(repoPath, hash, worktreePath)).find((file) => file.path === safe && file.oldPath);
	const paths = renamed?.oldPath ? [renamed.oldPath, safe] : [safe];
	return gitOut([
		"-C", worktree, "show", "-M", "-m", "--first-parent", "--diff-merges=first-parent",
		"--format=", "--unified=3", hash, "--", ...paths
	]);
}
