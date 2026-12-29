import fs, {TextDecoder, execFile, spawn, type Stats} from "../../../storage/git.js";
import path from "../../../storage/git.js";
import {createTwoFilesPatch} from "diff";
import {checkCleanChild} from "./submodule.js";
import {detectDriver} from "./driver.js";
import {assertRepoFilePath} from "./paths.js";
import {parseGitLog, parseNameStatus, parseStatusPorcelain, parseWorktreeList, type GitFileChange} from "./parse.js";
import {layoutCommitGraph, type GraphCommit} from "./graph.js";
import {redactGitText} from "./redact.js";

export const LOG_PAGE_SIZE = 200;

export type GitOverview = {
	degraded: boolean;
	worktrees: {path: string; branch: string | null; detached: boolean; shortHash: string}[];
};

export type GitLogPage = {commits: (GraphCommit & {unpushedTo?: string})[]; hasMore: boolean; pushNotice?: string};

export type GitBranchList = {
	current: string | null;
	head?: string;
	detached: boolean;
	branches: string[];
	merge?: {conflicts: string[]};
	cherryPick?: {commit: string; conflicts: string[]};
	revert?: {commit: string; conflicts: string[]; empty?: boolean};
};
export type GitMergeResult = GitBranchList & (
	{status: "merged" | "conflicts"} | {status: "unrelated"; confirmation: string}
);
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

export async function gitOut(args: string[], opts?: {emptyRepoOk?: boolean; okExit1?: boolean; indexFile?: string}): Promise<string> {
	try {
		const {stdout} = await execFile("git", args, {indexFile: opts?.indexFile});
		return stdout;
	} catch (err) {
		const execErr = err as {stderr?: string; stdout?: string; code?: number | string};
		if (opts?.okExit1 && execErr.code === 1) return String(execErr.stdout ?? "");
		const stderr = redactGitText(String(execErr.stderr ?? (err as Error).message ?? ""));
		if (opts?.emptyRepoOk && isEmptyRepoStderr(stderr)) return "";
		throw fail(stderr.startsWith("工作区过大") ? 413 : 400, stderr.trim() || "Git 命令失败");
	}
}

export function gitIn(args: string[], input: string, indexFile?: string): Promise<string> {
	return new Promise((resolve, reject) => {
		// The Rust host owns the process and enforces its 20-second timeout.
		const child = spawn("git", args, indexFile);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", chunk => { stdout += chunk; });
		child.stderr.on("data", chunk => { stderr += chunk; });
		child.on("error", err => reject(fail(400, err.message)));
		child.on("close", code => {
			if (code === 0) return resolve(stdout);
			const text = redactGitText(stderr).trim();
			if (/tell me who you are|user\.email|user\.name/i.test(text)) {
				return reject(fail(400, "请先在该仓库配置 Git 用户名和邮箱"));
			}
			reject(fail(400, text || "Git 命令失败"));
		});
		child.stdin.end(input);
	});
}

export function commitMessage(title: string, description: string): string {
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

// Read both tips from one reference listing. Subsequent Git commands must use
// immutable hashes so a concurrent fetch cannot change either side of the range.
export async function readPushRefs(worktree: string) {
	const text = await gitOut(["-C", worktree, "for-each-ref",
		"--format=%(HEAD)%00%(objectname)%00%(refname)%00%(upstream)%00%(symref)", "refs/heads", "refs/remotes"]);
	const tracking: Array<{local: string; upstream: string}> = [];
	const branches: Array<{remote: string; branch: string; hash: string}> = [];
	let current = "", head = "", upstream = "";
	for (const line of text.split(/\r?\n/)) {
		const [mark, hash, ref, tracked, symbolic] = line.split("\0");
		if (ref?.startsWith("refs/heads/")) {
			const local = ref.slice("refs/heads/".length);
			if (mark === "*") {
				current = local;
				head = hash;
				upstream = tracked.replace(/^refs\/remotes\//, "");
			}
			if (tracked.startsWith("refs/remotes/")) tracking.push({local, upstream:tracked.slice("refs/remotes/".length)});
		} else if (ref?.startsWith("refs/remotes/") && !symbolic) {
			const [, , remote, ...parts] = ref.split("/");
			branches.push({remote, branch:parts.join("/"), hash});
		}
	}
	return {current, head, upstream, branches, tracking};
}

type PushState = {
	counts: {ahead:number; behind:number} | null;
	unpushedHashes: string[];
	pushNotice?: string;
};

export async function readPushState(worktree: string, refs: Awaited<ReturnType<typeof readPushRefs>>): Promise<PushState> {
	const {head, current, upstream, branches} = refs;
	const missing = (pushNotice?: string): PushState => ({counts:null, unpushedHashes:[], pushNotice});
	if (!current || !head) return missing();
	if (!upstream) return missing(branches.some(b => b.branch === current) ? "当前分支未设置上游" : "当前分支尚未发布");
	const target = branches.find(b => b.remote + "/" + b.branch === upstream);
	if (!target) return missing("当前分支没有可用的远端跟踪分支");
	const unpushedHashes: string[] = [];
	let behind = 0;
	if (head !== target.hash) {
		try {
			// Each commit occurs once. Scan in place to avoid allocating an array
			// of every upstream-only commit when the current branch is far behind.
			const out = await gitOut(["-C", worktree, "rev-list", "--left-right", head + "..." + target.hash]);
			if (!out) return missing("暂时无法判断推送状态");
			for (let start = 0; start < out.length;) {
				const next = out.indexOf("\n", start);
				const line = out.slice(start, next < 0 ? out.length : next).trimEnd();
				if (!/^[<>](?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(line)) return missing("暂时无法判断推送状态");
				if (line[0] === "<") unpushedHashes.push(line.slice(1));
				else behind++;
				start = next < 0 ? out.length : next + 1;
			}
		} catch {
			return missing("暂时无法判断推送状态");
		}
	}
	return {counts:{ahead:unpushedHashes.length, behind}, unpushedHashes};
}

async function annotatePushState(worktree: string, page: GitLogPage) {
	const refs = await readPushRefs(worktree);
	const state = await readPushState(worktree, refs);
	if (state.pushNotice) page.pushNotice = state.pushNotice;
	const hashes = new Set(state.unpushedHashes);
	for (const commit of page.commits) {
		if (hashes.has(commit.hash)) commit.unpushedTo = refs.upstream;
	}
}

async function systemLog(worktree: string, all: boolean, skip: number, search?: string, author?: boolean, skipPushState = false): Promise<GitLogPage> {
	const args = [
		"-C", worktree, "log", "--topo-order", "-n", String(LOG_PAGE_SIZE + 1), `--skip=${skip}`, "--date=iso-strict",
		"--pretty=format:%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1f%b%x1e",
		...(search ? ["--fixed-strings", "-i", (author ? "--author=" : "--grep=") + search] : []),
		all ? "--all" : "HEAD"
	];
	const out = await gitOut(args, {emptyRepoOk: true});
	if (!out.trim()) return {commits: [], hasMore: false};
	const page = pageOf(parseGitLog(out));
	if (skipPushState) return page;
	try {
		await annotatePushState(worktree, page);
	} catch {
		page.pushNotice = "暂时无法判断推送状态";
	}
	return page;
}

async function systemOverview(repoPath: string): Promise<GitOverview> {
	const list = parseWorktreeList(await gitOut(["-C", repoPath, "worktree", "list", "--porcelain"]));
	const worktrees: GitOverview["worktrees"] = [];
	const registeredPath = fs.realpathSync.native(repoPath);
	// Git may list the primary worktree of an absorbed submodule as
	// .git/modules/<name>. Map only its verified gitdir, never a linked worktree.
	const primary = list[0];
	if (primary && fs.existsSync(primary.path) && fs.realpathSync.native(primary.path) !== registeredPath) {
		const [top, gitDir, parent] = (await gitOut(["-C",repoPath,"rev-parse","--show-toplevel",
			"--absolute-git-dir","--show-superproject-working-tree"])).trimEnd().split(/\r?\n/);
		if (parent && fs.realpathSync.native(top) === registeredPath &&
			fs.realpathSync.native(gitDir) === fs.realpathSync.native(primary.path)) primary.path = repoPath;
	}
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

export async function readOverview(repoPath: string): Promise<GitOverview> {
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	return systemOverview(repoPath);
}

export async function readLog(repoPath: string, opts: {worktreePath?: string; all: boolean; skip: number; search?: string; author?: boolean; skipPushState?: boolean}): Promise<GitLogPage> {
	assertSkip(opts.skip);
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, opts.worktreePath);
	return systemLog(worktree, opts.all, opts.skip, opts.search?.trim(), opts.author, opts.skipPushState);
}

export async function readCommitFiles(repoPath: string, hash: string, worktreePath?: string): Promise<GitFileChange[]> {
	assertCommitHash(hash);
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const text = await gitOut([
		"-C", worktree, "diff-tree", "--root", "-m", "--first-parent",
		"--diff-merges=first-parent", "--no-commit-id", "--name-status", "-z", "-r", "-M", hash
	]);
	return parseNameStatus(text);
}

export function assertBranchName(name: string): void {
	if (!name || name.startsWith("-") || name.includes("..") || /[\0\s~^:?*\[\\]/.test(name) || name.endsWith("/") || name.endsWith(".lock")) {
		throw fail(400, "分支名不合法");
	}
}

function needsSystemGit(): never {
	throw fail(400, "找不到可用的服务端 Git");
}

export async function systemBranches(worktree: string): Promise<GitBranchList> {
	const current = (await gitOut(["-C", worktree, "branch", "--show-current"], {emptyRepoOk: true})).trim();
	const names = (await gitOut(["-C", worktree, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], {emptyRepoOk: true}))
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const result: GitBranchList = {current: current || null, detached: current.length === 0, branches: names};
	const merge = await mergeState(worktree);
	if (merge) result.merge = merge;
	result.head = (await gitOut(["-C", worktree, "rev-parse", "--verify", "HEAD"], {emptyRepoOk: true})).trim();
	const cherryHead = await operationFile(worktree, "CHERRY_PICK_HEAD");
	if (fs.existsSync(cherryHead)) {
		result.cherryPick = {commit: fs.readFileSync(cherryHead, "utf8").trim(), conflicts: await unmergedPaths(worktree)};
	}
	const revertHead = await operationFile(worktree, "REVERT_HEAD");
	if (fs.existsSync(revertHead)) {
		result.revert = {commit: fs.readFileSync(revertHead, "utf8").trim(), conflicts: await unmergedPaths(worktree)};
		if (!result.revert.conflicts.length && !(await gitOut(["-C", worktree, "diff", "--cached", "--ignore-submodules=none", "--name-only", "-z"])).length) result.revert.empty = true;
	}
	return result;
}

export async function operationFile(worktree: string, name: string): Promise<string> {
	return path.resolve(worktree, (await gitOut(["-C", worktree, "rev-parse", "--git-path", name])).trim());
}

export async function assertNoOperation(worktree: string): Promise<void> {
	for (const name of ["MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
		if (fs.existsSync(await operationFile(worktree, name))) throw fail(400, "已有进行中的合并、撤销或变基操作，请先完成或中止");
	}
}

export async function mergeState(worktree: string): Promise<GitBranchList["merge"]> {
	const mergeHead = (await gitOut(["-C", worktree, "rev-parse", "--git-path", "MERGE_HEAD"])).trim();
	if (!fs.existsSync(path.resolve(worktree, mergeHead))) return undefined;
	return {conflicts: await unmergedPaths(worktree)};
}

export async function unmergedPaths(worktree: string): Promise<string[]> {
	return (await gitOut(["-C", worktree, "diff", "--name-only", "--diff-filter=U", "-z"]))
		.split("\0").filter(Boolean);
}

export async function readBranches(repoPath: string, worktreePath?: string): Promise<GitBranchList> {
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	return systemBranches(worktree);
}

export async function readWorkingFiles(repoPath: string, worktreePath?: string): Promise<GitFileChange[]> {
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const text = await gitOut(["-C", worktree, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
	return parseStatusPorcelain(text);
}

function worktreeFile(worktree: string, filePath: string): string {
	const abs = path.resolve(worktree, filePath);
	const relative = path.relative(worktree, abs);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw fail(400, "路径不合法");
	return abs;
}

export async function readWorkingDiff(repoPath: string, filePath: string, worktreePath?: string, known?: GitFileChange): Promise<string> {
	const safe = assertRepoFilePath(filePath);
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const abs = worktreeFile(worktree, safe);
	// A lexical path check does not protect against symlinked parent directories.
	let existingParent = path.dirname(abs);
	while (!fs.existsSync(existingParent)) existingParent = path.dirname(existingParent);
	const parentRelative = path.relative(fs.realpathSync.native(worktree), fs.realpathSync.native(existingParent));
	if (parentRelative === ".." || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) {
		throw fail(400, "路径不合法");
	}
	const change = known ?? (await readWorkingFiles(repoPath, worktreePath)).find((file) => file.path === safe);
	const paths = change?.oldPath ? [change.oldPath, safe] : [safe];
	let diff = "";
	try {
		diff = await gitOut(
			["--literal-pathspecs", "-C", worktree, "diff", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3", "HEAD", "--", ...paths],
			{okExit1: true}
		);
	} catch (err) {
		const message = (err as Error).message;
		if (!/bad revision|unknown revision|does not have any commits yet|Needed a single revision/i.test(message)) throw err;
	}
	if (diff.trim() || change?.status !== "A") return diff;
	let stat: Stats;
	try {
		stat = fs.lstatSync(abs);
	} catch (err) {
		if ((err as {code?: string}).code === "ENOENT") return diff;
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

function paths(raw: string): string[] {
	if (raw.includes("\uFFFD")) throw fail(400, "文件路径编码无法安全检查，操作已取消");
	return raw.split("\0").filter(Boolean);
}

// A directory is safe only for an existing gitlink that stays a gitlink.
// Query exact literal paths lazily so ordinary files need no extra Git calls.
async function checkGitlink(root: string, name: string, target?: string, hardReset = false) {
	const args = ["--literal-pathspecs", "-C", root];
	const index = await gitOut([...args, "ls-files", "--stage", "-z", "--", name]);
	const oid = index.split(" ")[1];
	if (index !== "160000 " + oid + " 0\t" + name + "\0") return false;
	if (!target) throw fail(400, "Stash 无法完整保存子模块修改，请先单独处理 " + name);
	const entry = await gitOut([...args, "ls-tree", "-z", target, "--", name]);
	if (!entry.startsWith("160000 commit ") || !entry.endsWith("\t" + name + "\0"))
		throw fail(400, "操作会移除或替换子模块 " + name + "，请先单独处理");
	const next = entry.slice("160000 commit ".length, entry.indexOf("\t"));
	// Non-recursive reset may be undoing a previous pointer change.
	if (hardReset && oid === next) return true;
	await checkCleanChild(root, name, oid, hardReset ? next : undefined);
	return true;
}

// A non-recursive operation stages the new pointer but leaves the child
// checked out at the original parent commit. Only this mismatch is expected.
export async function hasUnstagedChanges(worktree: string) {
	const raw = await gitOut(["-C", worktree, "status", "--porcelain=v2", "-z", "--no-renames",
		"--ignore-submodules=none", "--untracked-files=no"]);
	for (const row of paths(raw)) {
		const fields = row.split(" ");
		if (fields[0] === "1" && fields[1][1] === ".") continue;
		if (!row.startsWith("1 MM SC.. 160000 160000 160000 ")) return true;
		await checkCleanChild(worktree, fields.slice(8).join(" "), fields[6]);
	}
	return false;
}

// Git can silently replace ignored files. Inspect each component without following symlinks.
export async function protectLocalFiles(root: string, changes: string, target?: string, untracked = "") {
	const tracked = new Set(paths(await gitOut(["-C", root, "ls-files", "-z"])));
	const extra = new Set(paths(untracked));
	for (const name of new Set([...paths(changes), ...extra])) {
		const parts = name.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const relative = parts.slice(0, i).join("/");
			let stat;
			try {stat = fs.lstatSync(path.join(root, relative));}
			catch (err) {if ((err as {code?: string}).code === "ENOENT") break; throw err;}
			if (i < parts.length && stat.isDirectory()) continue;
			if (i === parts.length && tracked.has(name) && !extra.has(name)) {
				if (!stat.isDirectory() || await checkGitlink(root, name, target)) continue;
			}
			throw fail(400, `操作可能覆盖本地文件 ${relative}，请先移走该文件（包括被 Git 忽略的文件）`);
		}
	}
}

export type RemoteMergeSource = {remote: string; hash: string};

async function mergeSourceHash(root: string, branch: string, remoteSource?: RemoteMergeSource): Promise<string> {
	if (remoteSource === undefined) return (await gitOut(["-C", root, "rev-parse", "--verify", "refs/heads/" + branch])).trim();
	const {remote, hash} = remoteSource;
	const remotes = (await gitOut(["-C", root, "remote"])).split(/\r?\n/);
	const ref = `refs/remotes/${remote}/${branch}`;
	const [name, tip, sym, type] = (await gitOut(["-C", root, "for-each-ref", "--count=1",
		"--format=%(refname)%00%(objectname)%00%(symref)%00%(objecttype)", ref])).trim().split("\0");
	if (!remotes.includes(remote) || name !== ref || sym || type !== "commit" || tip !== hash) {
		throw fail(409, "远端分支已变化，请刷新后重试");
	}
	return tip;
}

export async function mergeBranch(
	repoPath: string, branch: string, targetBranch: string, worktreePath?: string, confirmUnrelated?: string,
	remoteSource?: RemoteMergeSource
): Promise<GitMergeResult> {
	assertBranchName(branch);
	assertBranchName(targetBranch);
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const listed = await systemBranches(worktree);
	if (!listed.current || listed.current !== targetBranch) throw fail(400, "当前分支已变化，请刷新后重新确认合并方向");
	await assertNoOperation(worktree);
	if (remoteSource === undefined) {
		if (branch === listed.current) throw fail(400, "不能合并分支自身");
		if (!listed.branches.includes(branch)) throw fail(400, "分支不存在");
	}
	if ((await readWorkingFiles(repoPath, worktreePath)).length) {
		throw fail(400, "存在未提交修改，请先提交或暂存到 Stash 后再合并");
	}
	// Git's ort strategy may overwrite ignored files even with --no-overwrite-ignore.
	// Inspect the actual merged tree, including rename and directory conflicts.
	const root = (await gitOut(["-C", worktree, "rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
	const source = await mergeSourceHash(root, branch, remoteSource);
	// Bind consent to both tips so a changed branch requires a fresh decision.
	const confirmation = listed.head + ":" + source;
	if (confirmUnrelated !== undefined && confirmUnrelated !== confirmation) {
		throw fail(409, "分支已变化，请刷新后重新确认合并");
	}
	const base = await gitOut(["-C", root, "merge-base", "HEAD", source], {okExit1: true});
	if (!base.trim() && !confirmUnrelated) return {...listed, status: "unrelated", confirmation};
	const options = base.trim() ? [] : ["--allow-unrelated-histories"];
	const preview = await gitOut(["-C", root, "merge-tree", "--write-tree", "--no-messages", ...options, "HEAD", source], {okExit1: true});
	const tree = preview.split("\n")[0];
	if (!/^[0-9a-f]{40,64}$/.test(tree)) throw fail(400, "无法预检合并结果");
	const changes = await gitOut(["-C", root, "diff", "--ignore-submodules=none", "--name-only", "--no-renames", "-z", "HEAD", tree, "--"]);
	await protectLocalFiles(root, changes, tree);
	if (await mergeSourceHash(root, branch, remoteSource) !== source ||
		(await gitOut(["-C", root, "branch", "--show-current"])).trim() !== targetBranch ||
		(await gitOut(["-C", root, "rev-parse", "HEAD"])).trim() !== listed.head) {
		throw fail(409, "分支已变化，请刷新后重新确认合并");
	}
	// A concurrent fetch must not change the commit after the overwrite check.
	const mergeRef = remoteSource === undefined ? `refs/heads/${branch}` : source;
	try {
		await gitOut(["-C", worktree, "-c", "submodule.recurse=false", "merge", ...options, "--no-overwrite-ignore", "--no-edit", "--no-autostash", "--no-squash", "--commit", "--", mergeRef]);
	} catch (err) {
		const state = await systemBranches(worktree);
		if (state.merge?.conflicts.length) return {...state, status: "conflicts"};
		throw err;
	}
	return {...await systemBranches(worktree), status: "merged"};
}

export async function abortMerge(repoPath: string, targetBranch: string, worktreePath?: string): Promise<GitBranchList> {
	assertBranchName(targetBranch);
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const state = await systemBranches(worktree);
	if (state.current !== targetBranch) throw fail(400, "当前分支已变化，请刷新后重试");
	if (!state.merge) throw fail(400, "当前没有进行中的合并");
	await gitOut(["-C", worktree, "-c", "submodule.recurse=false", "merge", "--abort"]);
	return systemBranches(worktree);
}

export async function compareCommits(repo: string, from: string, to: string, file?: string, worktreePath?: string) {
	assertCommitHash(from);
	assertCommitHash(to);
	const root = await resolveWorktree(repo, worktreePath);
	const args = ["--literal-pathspecs", "-C", root, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M"];
	const files = parseNameStatus(await gitOut([...args, "--name-status", "-z", from, to, "--"]));
	if (!file) return files;
	const selected = files.find(f => f.path === file);
	if (!selected) throw fail(400, "文件不在本次比较范围内");
	return gitOut([...args, from, to, "--", ...(selected.oldPath ? [selected.oldPath] : []), file]);
}

export async function readCommitPatch(repoPath: string, hash: string, worktreePath?: string): Promise<{text: string | null; base64: string}> {
	assertCommitHash(hash);
	if ((await detectDriver()) === "unavailable") throw fail(400, "导出完整补丁需要本机 Git");
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const oid = (await gitOut(["-C", worktree, "rev-parse", "--verify", `${hash}^{commit}`])).trim();
	try {
		const {stdout} = await execFile("git", ["-c", "core.quotepath=true", "-C", worktree, "show", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--root", "--format=", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "-M", "--diff-merges=first-parent", oid, "--"], {encoding: "buffer"});
		let text: string | null = null;
		try {text = new TextDecoder().decode(stdout);} catch { /* Keep original bytes for download. */ }
		return {text, base64: stdout.toString("base64")};
	} catch (err) {throw fail(400, redactGitText(String((err as {stderr?: string}).stderr || (err as Error).message)));}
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
			} catch (err) {if ((err as {code?: string}).code === "ENOENT") break; throw err;}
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
	if ((await detectDriver()) === "unavailable") throw fail(400, "撤销提交需要本机 Git");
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
		await gitOut(["-C", worktree, "-c", "submodule.recurse=false", "revert", "--no-edit", "--no-rerere-autoupdate", ...(parents.length > 2 ? ["-m", "1"] : []), oid]);
	} catch (err) {
		const state = await systemBranches(worktree);
		if (state.revert) return {...state, status: "conflicts"};
		throw err;
	}
	return {...await systemBranches(worktree), status: "reverted"};
}

export async function continueRevert(repoPath: string, guard: RevertGuard, worktreePath?: string): Promise<GitBranchList> {
	if ((await detectDriver()) === "unavailable") throw fail(400, "撤销提交需要本机 Git");
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const state = await assertRevertGuard(worktree, guard, true);
	if (state.revert!.conflicts.length) throw fail(400, "存在未解决的冲突，请先处理并保存");
	if (state.revert!.empty) throw fail(400, "解决结果与当前版本相同，没有需要撤销的改动，请中止此次撤销");
	if (await hasUnstagedChanges(worktree)) throw fail(400, "存在尚未保存并暂存的修改，请先处理后继续撤销");
	await gitOut(["-C", worktree, "-c", "submodule.recurse=false", "revert", "--continue", "--no-edit"]);
	return systemBranches(worktree);
}

export async function abortRevert(repoPath: string, guard: RevertGuard, worktreePath?: string): Promise<GitBranchList> {
	if ((await detectDriver()) === "unavailable") throw fail(400, "撤销提交需要本机 Git");
	const worktree = await resolveWorktree(repoPath, worktreePath);
	await assertRevertGuard(worktree, guard, true);
	await gitOut(["-C", worktree, "-c", "submodule.recurse=false", "revert", "--abort"]);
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
			let stat: Stats;
			try {stat = fs.lstatSync(path.join(worktree, relative));}
			catch (err) {if ((err as {code?: string}).code === "ENOENT") break; throw err;}
			if (tracked.has(relative) && !stat.isDirectory()) {
				// Git replaces a tracked file/symlink before restoring descendants; never follow it.
				if (count < parts.length) break;
				continue;
			}
			if (stat.isDirectory()) {
				if (tracked.has(relative) && await checkGitlink(worktree, relative, target, true)) continue;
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
	if ((await detectDriver()) === "unavailable") throw fail(400, "重置分支需要本机 Git");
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
	if ((await detectDriver()) === "unavailable") needsSystemGit();
	const worktree = await resolveWorktree(repoPath, worktreePath);
	const renamed = (await readCommitFiles(repoPath, hash, worktreePath)).find((file) => file.path === safe && file.oldPath);
	const paths = renamed?.oldPath ? [renamed.oldPath, safe] : [safe];
	return gitOut([
		"--literal-pathspecs", "-C", worktree, "show", "-M", "-m", "--no-ext-diff", "--no-textconv", "--no-color", "--first-parent", "--diff-merges=first-parent",
		"--format=", "--unified=3", hash, "--", ...paths
	]);
}
