import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE = apiUrl("/git");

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
	commits: GitCommit[];
	hasMore: boolean;
};

export type GitFileChange = {
	path: string;
	status: "A" | "M" | "D" | "R";
	oldPath?: string;
};

export type GitBranchList = {
	current: string | null;
	detached: boolean;
	branches: string[];
};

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

function getOverview(id: string) {
	return defaultInstance.get<GitOverview>(repoUrl(id, "/overview"));
}

function withWorktree(path: string, worktree?: string): string {
	if (!worktree) return path;
	const join = path.includes("?") ? "&" : "?";
	return `${path}${join}worktree=${encodeURIComponent(worktree)}`;
}

function listBranches(id: string, worktree?: string) {
	return defaultInstance.get<GitBranchList>(withWorktree(repoUrl(id, "/branches"), worktree));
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

function commitChanges(id: string, body: {title: string; description: string}, worktree?: string) {
	return defaultInstance.post<{hash: string}>(withWorktree(repoUrl(id, "/commit"), worktree), body);
}

function switchBranch(id: string, branch: string, worktree?: string) {
	return defaultInstance.post<GitBranchList>(withWorktree(repoUrl(id, "/switch"), worktree), {branch});
}

function getLog(id: string, query: {worktree?: string; all?: boolean; skip?: number}) {
	const q = new URLSearchParams();
	if (query.worktree) q.set("worktree", query.worktree);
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

export default {
	listRepos,
	addRepo,
	renameRepo,
	deleteRepo,
	getOverview,
	listBranches,
	getChanges,
	getChangeDiff,
	commitChanges,
	switchBranch,
	getLog,
	getCommitFiles,
	getFileDiff
};
