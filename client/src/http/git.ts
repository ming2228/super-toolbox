import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/git");

export type GitAccess = {local: boolean; credentials: boolean; system: boolean};

export type GitRepo = {
	id: string;
	name: string;
	path: string;
	updateAt: number;
};

export type GitWorktree = {
	path: string;
	branch: string | null;
	detached: boolean;
	shortHash: string;
};

export type GitOverview = {
	degraded: boolean;
	worktrees: GitWorktree[];
};

export type GitCommit = {
	unpushedTo?: string;
	hash: string;
	parents: string[];
	author: string;
	date: string;
	subject: string;
	body: string;
	refs: string[];
	lane: number;
	parentLanes: number[];
};

export type GitLogPage = {
	pushNotice?: string;
	commits: GitCommit[];
	hasMore: boolean;
};

export type GitFileChange = {
	path: string;
	status: "A" | "M" | "D" | "R";
	oldPath?: string;
};

export type GitBranchList = {
	previous?: string;
	current: string | null;
	head?: string;
	detached: boolean;
	branches: string[];
	merge?: {conflicts: string[]};
	cherryPick?: {commit: string; conflicts: string[]};
	revert?: {commit: string; conflicts: string[]; empty?: boolean};
};
export type RevertGuard = {branch: string; head: string; commit?: string};
export type ResetMode = "soft" | "mixed" | "hard";
export type GitRevertResult = GitBranchList & {status: "reverted" | "conflicts"};

export type GitMergeResult = GitBranchList & {status: "merged" | "conflicts"};
export type ConflictSide = {text: string | null; mode: string; size: number};
export type GitConflict = {
	path: string; version: string; working: string | null; markerSize: number; baseMerge?: string | null;
	base: ConflictSide | null; ours: ConflictSide | null; theirs: ConflictSide | null;
};
export type ConflictResolution = {path: string; version: string; choice: "manual" | "ours" | "theirs"; content?: string};

function repoUrl(id: string, suffix = ""): string {
	return BASE + `/repos/${encodeURIComponent(id)}${suffix}`;
}

function listRepos() {
	return defaultInstance.get<GitRepo[]>(BASE + "/repos");
}

function addRepo(body: {path: string; name?: string}) {
	return defaultInstance.post<GitRepo>(BASE + "/repos", body);
}

function renameRepo(id: string, name: string) {
	return defaultInstance.post<GitRepo>(repoUrl(id, "/rename"), {name});
}

function deleteRepo(id: string) {
	return defaultInstance.post<null>(repoUrl(id, "/delete"), {});
}

const workspaceRead = {timeout: 25_000, timeoutErrorMessage: "读取 Git 工作区超时，已暂停自动刷新。请检查仓库和忽略规则后重试。"};
function getOverview(id: string) {
	return defaultInstance.get<GitOverview>(repoUrl(id, "/overview"), undefined, workspaceRead);
}

function withWorktree(path: string, worktree?: string): string {
	if (!worktree) return path;
	const join = path.includes("?") ? "&" : "?";
	return `${path}${join}worktree=${encodeURIComponent(worktree)}`;
}

function reveal(id: string, worktree?: string) {
	return defaultInstance.post<null>(withWorktree(repoUrl(id, "/reveal"), worktree), {});
}

function listBranches(id: string, worktree?: string) {
	return defaultInstance.get<GitBranchList>(withWorktree(repoUrl(id, "/branches"), worktree), undefined, workspaceRead);
}

function getChanges(id: string, worktree?: string) {
	return defaultInstance.get<GitFileChange[]>(withWorktree(repoUrl(id, "/changes"), worktree));
}

function getChangeDiff(id: string, path: string, worktree?: string) {
	const q = new URLSearchParams();
	if (worktree) q.set("worktree", worktree);
	q.set("path", path);
	return defaultInstance.get<string>(repoUrl(id, `/changes/diff?${q.toString()}`));
}

export type WorkspaceFile = GitFileChange & {staged: boolean; unstaged: boolean};
export type Selection = {branch: string | null; head: string; version: string; files: WorkspaceFile[]; untrackedCount: number; conflicts: boolean};

function selection(id: string, worktree?: string) {
	return defaultInstance.get<Selection>(withWorktree(repoUrl(id, "/selection"), worktree), undefined, workspaceRead);
}
function selectionDiff(id: string, path: string, stagedOnly: boolean, worktree?: string) {
	const q = new URLSearchParams({path, stagedOnly: stagedOnly ? "1" : "0"});
	return defaultInstance.get<string>(withWorktree(repoUrl(id, "/selection/diff?" + q), worktree));
}
function discard(id: string, path: string, version: string, worktree?: string) {
	return defaultInstance.post<null>(withWorktree(repoUrl(id, "/discard"), worktree), {path, version});
}
function compare(id: string, from: string, to: string, worktree?: string, path?: string) {
	const q = new URLSearchParams({from, to});
	if (path) q.set("path", path);
	return defaultInstance.get<GitFileChange[] | string>(withWorktree(repoUrl(id, "/compare?" + q), worktree));
}
function commitChanges(id: string, body: {title: string; description: string; version: string; paths: string[]; stagedOnly: boolean}, worktree?: string) {
	return defaultInstance.post<{hash: string}>(withWorktree(repoUrl(id, "/commit"), worktree), body);
}

export type SwitchTarget = {branch: string; track?: {remote: string; branch: string; url: string; hash: string}};
function switchBranch(id: string, target: SwitchTarget, state: Pick<Selection, "branch" | "head" | "version">, worktree?: string, save?: "stash" | "temp",
	flags?: {ignoreConfirmed: true; untrackedOnly?: boolean}) {
	return defaultInstance.post<GitBranchList>(withWorktree(repoUrl(id, "/switch"), worktree), {
		...target, current:state.branch, head:state.head, version:state.version, save, ...flags
	});
}

function mergeBranch(id: string, branch: string, targetBranch: string, worktree?: string) {
	return defaultInstance.post<GitMergeResult>(withWorktree(repoUrl(id, "/merge"), worktree), {branch, targetBranch});
}

function abortMerge(id: string, targetBranch: string, worktree?: string) {
	return defaultInstance.post<GitBranchList>(withWorktree(repoUrl(id, "/merge/abort"), worktree), {targetBranch});
}

function readConflict(id: string, path: string, worktree?: string) {
	return defaultInstance.get<GitConflict>(withWorktree(repoUrl(id, `/conflict?path=${encodeURIComponent(path)}`), worktree));
}

function resolveConflict(id: string, body: ConflictResolution, worktree?: string) {
	return defaultInstance.post<GitBranchList>(withWorktree(repoUrl(id, "/conflict/resolve"), worktree), body);
}

function getLog(id: string, query: {worktree?: string; all?: boolean; skip?: number; search?: string; author?: boolean}) {
	const q = new URLSearchParams();
	if (query.worktree) q.set("worktree", query.worktree);
	if (query.search) q.set("search", query.search);
	if (query.author) q.set("author", "1");
	q.set("all", query.all ? "1" : "0");
	q.set("skip", String(query.skip ?? 0));
	return defaultInstance.get<GitLogPage>(repoUrl(id, `/log?${q.toString()}`));
}

function getCommitFiles(id: string, hash: string, worktree?: string) {
	const q = worktree ? `?worktree=${encodeURIComponent(worktree)}` : "";
	return defaultInstance.get<GitFileChange[]>(
		repoUrl(id, `/commits/${encodeURIComponent(hash)}/files${q}`)
	);
}

function getFileDiff(id: string, hash: string, path: string, worktree?: string) {
	const q = new URLSearchParams();
	if (worktree) q.set("worktree", worktree);
	q.set("path", path);
	return defaultInstance.get<string>(
		repoUrl(id, `/commits/${encodeURIComponent(hash)}/diff?${q.toString()}`)
	);
}

function getCommitPatch(id: string, hash: string, worktree?: string) {
	return defaultInstance.get<{text: string | null; base64: string}>(withWorktree(repoUrl(id, `/commits/${encodeURIComponent(hash)}/patch`), worktree));
}

function revertCommit(id: string, hash: string, guard: RevertGuard, worktree?: string) {
	return defaultInstance.post<GitRevertResult>(withWorktree(repoUrl(id, "/revert"), worktree), {...guard, hash});
}

function continueRevert(id: string, guard: RevertGuard, worktree?: string) {
	return defaultInstance.post<GitBranchList>(withWorktree(repoUrl(id, "/revert/continue"), worktree), guard);
}

function abortRevert(id: string, guard: RevertGuard, worktree?: string) {
	return defaultInstance.post<GitBranchList>(withWorktree(repoUrl(id, "/revert/abort"), worktree), guard);
}

function resetBranch(id: string, hash: string, mode: ResetMode, guard: RevertGuard, discardChanges: boolean, worktree?: string) {
	return defaultInstance.post<GitBranchList>(withWorktree(repoUrl(id, "/reset"), worktree), {...guard, hash, mode, discardChanges});
}

export default {
	access: () => defaultInstance.get<GitAccess>(BASE + "/access"),
	listRepos,
	addRepo,
	renameRepo,
	deleteRepo,
	getOverview,
	revision: (id: string, worktree: string | undefined, signal: AbortSignal) =>
		defaultInstance.get<{refs: string; worktree: string; stash: string}>(
			withWorktree(repoUrl(id, "/revision"), worktree), undefined, {signal}),
	reveal,
	listBranches,
	getChanges,
	getChangeDiff,
	selection,
	selectionDiff,
	discard,
	compare,
	commitChanges,
	switchBranch,
	mergeBranch,
	abortMerge,
	readConflict,
	resolveConflict,
	getLog,
	getCommitFiles,
	getFileDiff,
	getCommitPatch,
	revertCommit,
	continueRevert,
	abortRevert,
	resetBranch
};
