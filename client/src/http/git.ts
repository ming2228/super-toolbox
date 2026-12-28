import type {Submodule, SubmoduleNavigation} from "../../../shared/gitSubmodule.ts";
import type {Revision} from "../components/git/gitRefresh";
import type {AuthResult} from "../components/git/gitRemoteAuth.ts";
import {parseWorkspace} from "../components/git/parseWorkspace";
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
	status: "A" | "M" | "D" | "R" | "T";
	oldPath?: string;
};

export type GitBranchList = {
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

export type GitMergeResult = GitBranchList & (
	{status: "merged" | "conflicts"} | {status: "unrelated"; confirmation: string}
);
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

export type RelocationPreview = {path: string; name: string; existingId?: string; remoteChanged: boolean};

function previewRelocation(repo: GitRepo, path: string) {
	return defaultInstance.post<RelocationPreview>(repoUrl(repo.id, "/relocate"), {path, expectedPath:repo.path, preview:true});
}

function relocateRepo(repo: GitRepo, path: string, syncName: boolean) {
	return defaultInstance.post<GitRepo>(repoUrl(repo.id, "/relocate"), {path, expectedPath:repo.path, preview:false, syncName});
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

export type WorkspaceFile = GitFileChange & {submodule?: Submodule; staged: boolean; unstaged: boolean};
export type Selection = {revision?: Revision; branch: string | null; head: string; version: string; files: WorkspaceFile[]; untrackedCount: number; conflicts: boolean};

function selection(id: string, worktree?: string) {
	return defaultInstance.get<Selection>(withWorktree(repoUrl(id, "/selection"), worktree), undefined, workspaceRead);
}
async function browse(id: string, worktree?: string): Promise<AppClient.Result<Selection>> {
	const response = await defaultInstance.get<Selection & {large?: boolean; raw?: string}>(
		withWorktree(repoUrl(id, "/selection?browse=1"), worktree), undefined, workspaceRead);
	if (!response.success || !response.result?.large) return response;
	try {
		const {raw, version, revision} = response.result;
		return {...response, result: {...parseWorkspace(raw ?? ""), version, revision}};
	} catch (error) {
		return {...response, success: false, code: 500, message: (error as Error).message, result: null as unknown as Selection};
	}
}

function prepareSelection(id: string, paths: string[], version: string, worktree: string | undefined, seen: Map<string,string>) {
	const previews = paths.filter(path => seen.has(path)).map(path => [path, seen.get(path)]);
	return defaultInstance.post<{version: string}>(withWorktree(repoUrl(id, "/selection/prepare"), worktree), {paths, version, previews});
}

function selectionDiff(id: string, path: string, stagedOnly: boolean, worktree: string | undefined, oldPath: string | undefined, large: boolean, signal: AbortSignal) {
	const q = new URLSearchParams({path, stagedOnly: stagedOnly ? "1" : "0"});
	if (oldPath) q.set("oldPath", oldPath);
	if (large) q.set("preview", "1");
	return defaultInstance.get<string | {text:string; fingerprint:string; submodulePath?:string}>(withWorktree(repoUrl(id, "/selection/diff?" + q), worktree), undefined, {signal});
}
function discard(id: string, paths: string[], version: string, worktree?: string) {
	return defaultInstance.post<null>(withWorktree(repoUrl(id, "/discard"), worktree), paths.length === 1 ? {path:paths[0],version} : {paths,version});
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
	flags?: {ignoreConfirmed?: boolean; untrackedOnly?: boolean}) {
	return defaultInstance.post<GitBranchList>(withWorktree(repoUrl(id, "/switch"), worktree), {
		...target, current:state.branch, head:state.head, version:state.version, save, ...flags
	});
}

function remoteUrl(id: string, worktree?: string) {
	return withWorktree(repoUrl(id, "/remote"), worktree);
}

function runRemote(endpoint: string, action: string, body: object) {
	const clone = action === "clone";
	return defaultInstance.post<{id: string; fetched?: string; url?: string} & AuthResult>(
		clone ? BASE + "/clone" : endpoint, clone ? body : {...body, action}, {timeout: 150_000});
}

function mergeBranch(id: string, branch: string, targetBranch: string, worktree?: string, confirmUnrelated?: string,
	remoteSource?: {remote: string; hash: string}) {
	return defaultInstance.post<GitMergeResult>(withWorktree(repoUrl(id, "/merge"), worktree), {branch, targetBranch, confirmUnrelated, remoteSource});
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
	// The Git page shares push state across all pages via /remote.
	q.set("skipPushState", "1");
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
	previewRelocation,
	relocateRepo,
	renameRepo,
	deleteRepo,
	getOverview,
	submodules: (id: string, worktree?: string) =>
		defaultInstance.get<SubmoduleNavigation>(withWorktree(repoUrl(id, "/submodules"), worktree), undefined, workspaceRead),
	checkoutParentVersion: (id: string, guard: {target:string; head:string; branch:string | null}, worktree?: string) =>
		defaultInstance.post<null>(withWorktree(repoUrl(id, "/submodules/checkout"), worktree), guard),
	revision: (id: string, worktree: string | undefined, signal: AbortSignal, large = false) =>
		defaultInstance.get<{refs: string; worktree: string; stash: string}>(
			withWorktree(repoUrl(id, large ? "/revision?large=1" : "/revision"), worktree), undefined, {signal}),
	reveal,
	listBranches,
	getChanges,
	getChangeDiff,
	selection,
	browse,
	prepareSelection,
	selectionDiff,
	discard,
	compare,
	commitChanges,
	switchBranch,
	remoteUrl,
	runRemote,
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
