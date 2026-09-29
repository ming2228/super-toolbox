import fs from "fs";
import path from "path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import git from "isomorphic-git";
import {createTwoFilesPatch} from "diff";
import {detectDriver} from "./driver.js";
import {assertRepoFilePath} from "./paths.js";
import {parseGitLog, parseNameStatus, parseWorktreeList, type GitFileChange} from "./parse.js";
import {layoutCommitGraph, type GraphCommit} from "./graph.js";
import {redactGitText} from "./redact.js";

const execFileAsync = promisify(execFile);
export const LOG_PAGE_SIZE = 200;

export type GitOverview = {
	degraded: boolean;
	worktrees: {path: string; branch: string | null; detached: boolean; shortHash: string}[];
};

export type GitLogPage = {commits: GraphCommit[]; hasMore: boolean};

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

async function gitOut(args: string[], opts?: {emptyRepoOk?: boolean}): Promise<string> {
	try {
		const {stdout} = await execFileAsync("git", args, {timeout: 20000, windowsHide: true, maxBuffer: 20 * 1024 * 1024});
		return stdout;
	} catch (err) {
		const stderr = redactGitText(String((err as {stderr?: string}).stderr ?? (err as Error).message ?? ""));
		if (opts?.emptyRepoOk && isEmptyRepoStderr(stderr)) return "";
		throw fail(400, stderr.trim() || "Git 命令失败");
	}
}

async function commonDir(dir: string): Promise<string> {
	const raw = (await gitOut(["-C", dir, "rev-parse", "--git-common-dir"])).trim();
	return path.resolve(dir, raw);
}

async function resolveWorktree(repoPath: string, worktreePath?: string): Promise<string> {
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
		"--pretty=format:%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e",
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
	const rows = slice.map((item) => ({
		hash: item.oid,
		parents: item.parent,
		author: item.name,
		date: new Date(item.timestamp * 1000).toISOString(),
		subject: item.message.split("\n")[0] ?? "",
		refs: []
	}));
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
		"--diff-merges=first-parent", "--no-commit-id", "--name-status", "-r", "-M", hash
	]);
	return parseNameStatus(text);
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
	return gitOut([
		"-C", worktree, "show", "-m", "--first-parent", "--diff-merges=first-parent",
		"--format=", "--unified=3", hash, "--", safe
	]);
}
