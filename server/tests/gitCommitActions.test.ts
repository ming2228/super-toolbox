import {beforeEach, afterEach, it} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as read from "../src/utils/git/read.js";
import {readConflict, resolveConflict} from "../src/utils/git/conflicts.js";

let root: string;
function git(...args: string[]) {
	return execFileSync("git", args, {cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
}
function commit(text: string) {
	fs.writeFileSync(path.join(root, "a.txt"), text);
	git("add", "a.txt");
	git("commit", "-m", text.trim());
	return git("rev-parse", "HEAD");
}
function expected() {return {branch: "main", head: git("rev-parse", "HEAD")};}
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "git-commit-actions-"));
	git("init", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.invalid");
	commit("base\n");
});
afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

it("reads an applicable patch for root, binary and merge commits without including local edits", async () => {
	const first = git("rev-parse", "HEAD");
	const rootPatch = await read.readCommitPatch(root, first);
	assert.match(rootPatch.text!, /\+base/);
	execFileSync("git", ["apply", "--check", "--reverse"], {cwd: root, input: Buffer.from(rootPatch.base64, "base64")});
	git("switch", "-c", "feature");
	fs.writeFileSync(path.join(root, "binary.dat"), Buffer.from([0, 1, 2, 3]));
	git("add", "."); git("commit", "-m", "binary");
	git("switch", "main"); commit("main\n");
	git("merge", "--no-ff", "feature", "-m", "merge");
	const patch = await read.readCommitPatch(root, git("rev-parse", "HEAD"));
	assert.match(patch.text!, /GIT binary patch/);
	assert.match(patch.text!, /binary.dat/);
	assert.doesNotMatch(patch.text!, /\+main/);
	execFileSync("git", ["apply", "--check", "--reverse"], {cwd: root, input: Buffer.from(patch.base64, "base64")});
	fs.writeFileSync(path.join(root, "a.txt"), "local secret\n");
	assert.doesNotMatch((await read.readCommitPatch(root, first)).text!, /local secret/);
	await assert.rejects(read.readCommitPatch(root, "--output=oops"), /哈希/);
});

it("reverts a commit by appending a new commit without rewriting history", async () => {
	const target = commit("changed\n");
	const result = await read.revertCommit(root, target, expected());
	assert.equal(result.status, "reverted");
	assert.equal(git("rev-parse", "HEAD^"), target);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "base\n");
	assert.match(git("log", "-1", "--format=%B"), new RegExp(target));
	assert.equal(result.revert, undefined);
});

it("rejects dirty, stale and invalid requests before changing files or HEAD", async () => {
	const target = commit("changed\n");
	fs.writeFileSync(path.join(root, "keep.txt"), "keep");
	await assert.rejects(read.revertCommit(root, target, expected()), /未提交/);
	assert.equal(fs.readFileSync(path.join(root, "keep.txt"), "utf8"), "keep");
	fs.unlinkSync(path.join(root, "keep.txt"));
	await assert.rejects(read.revertCommit(root, target, {...expected(), branch: "other"}), /当前分支/);
	await assert.rejects(read.revertCommit(root, target, {...expected(), head: git("rev-parse", "HEAD^")}), /变化/);
	await assert.rejects(read.revertCommit(root, "--abort", expected()), /哈希/);
	assert.equal(git("rev-parse", "HEAD"), target);
});

it("exposes revert conflicts to the existing resolver and continues with the saved result", async () => {
	const target = commit("changed\n");
	const before = commit("later\n");
	const guard = {...expected(), commit: target};
	const result = await read.revertCommit(root, target, guard);
	assert.equal(result.status, "conflicts");
	assert.deepEqual((await read.readBranches(root)).revert, {commit: target, conflicts: ["a.txt"]});
	await assert.rejects(read.continueRevert(root, guard), /冲突/);
	await assert.rejects(read.commitWorkingChanges(root, "wrong", ""), /撤销/);
	await assert.rejects(read.mergeBranch(root, "main", "main"), /撤销/);
	await assert.rejects(read.revertCommit(root, target, expected()), /撤销/);
	const conflict = await readConflict(root, "a.txt");
	assert.equal(conflict.ours?.text, "later\n");
	assert.equal(conflict.theirs?.text, "base\n");
	const state = await resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "manual", content: "resolved\n"});
	assert.deepEqual(state.revert?.conflicts, []);
	await read.continueRevert(root, guard);
	assert.equal(git("rev-parse", "HEAD^"), before);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "resolved\n");
	assert.equal((await read.readBranches(root)).revert, undefined);
	assert.equal(git("status", "--porcelain"), "");
});

it("aborts a revert and rejects stale operation guards without altering the conflict", async () => {
	const target = commit("changed\n");
	const before = commit("later\n");
	const guard = {...expected(), commit: target};
	await read.revertCommit(root, target, guard);
	await assert.rejects(read.abortRevert(root, {...guard, commit: before}), /变化/);
	assert.deepEqual((await read.readBranches(root)).revert?.conflicts, ["a.txt"]);
	await read.abortRevert(root, guard);
	assert.equal(git("rev-parse", "HEAD"), before);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "later\n");
	assert.equal(git("status", "--porcelain"), "");
});

it("reverts merge changes against the explicitly chosen first parent", async () => {
	git("switch", "-c", "feature");
	fs.writeFileSync(path.join(root, "feature.txt"), "feature\n");
	git("add", "."); git("commit", "-m", "feature");
	git("switch", "main"); commit("main\n");
	git("merge", "--no-ff", "feature", "-m", "merge");
	const merge = git("rev-parse", "HEAD");
	await read.revertCommit(root, merge, expected());
	assert.equal(git("rev-parse", "HEAD^"), merge);
	assert.equal(fs.existsSync(path.join(root, "feature.txt")), false);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "main\n");
});

it("preserves ignored files that would be overwritten by restoring a deleted path", async () => {
	git("rm", "a.txt"); git("commit", "-m", "delete");
	const target = git("rev-parse", "HEAD");
	fs.appendFileSync(path.join(root, ".git/info/exclude"), "\na.txt\n");
	fs.writeFileSync(path.join(root, "a.txt"), "local secret\n");
	await assert.rejects(read.revertCommit(root, target, expected()), /本地文件/);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "local secret\n");
	assert.equal(git("rev-parse", "HEAD"), target);
});

it("protects ignored files when reverting a file-to-symlink type change", async () => {
	fs.unlinkSync(path.join(root, "a.txt")); fs.symlinkSync("target", path.join(root, "a.txt"));
	git("add", "a.txt"); git("commit", "-m", "change type");
	const target = git("rev-parse", "HEAD");
	git("rm", "a.txt"); git("commit", "-m", "remove link");
	fs.appendFileSync(path.join(root, ".git/info/exclude"), "\na.txt\n");
	fs.writeFileSync(path.join(root, "a.txt"), "local secret\n");
	await assert.rejects(read.revertCommit(root, target, expected()), /本地文件/);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "local secret\n");
});

it("exports byte-preserving patches regardless of local color and prefix configuration", async () => {
	fs.writeFileSync(path.join(root, "a.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
	git("add", "."); git("commit", "-m", "old encoding");
	fs.writeFileSync(path.join(root, "a.txt"), Buffer.from([0x6e, 0x61, 0xef, 0x76, 0x65, 0x0a]));
	git("add", "."); git("commit", "-m", "new encoding");
	git("config", "color.ui", "always"); git("config", "diff.noprefix", "true");
	const patch = await read.readCommitPatch(root, git("rev-parse", "HEAD"));
	assert.equal(patch.text, null);
	const bytes = Buffer.from(patch.base64, "base64");
	assert.equal(bytes.includes(Buffer.from("\x1b[")), false);
	execFileSync("git", ["apply", "--check", "--reverse"], {cwd: root, input: bytes});
});

it("identifies a no-effect conflict resolution and explains why it cannot continue", async () => {
	const target = commit("changed\n"); commit("later\n");
	const guard = {...expected(), commit: target};
	await read.revertCommit(root, target, guard);
	const conflict = await readConflict(root, "a.txt");
	const state = await resolveConflict(root, {path: "a.txt", version: conflict.version, choice: "ours"});
	assert.equal(state.revert?.empty, true);
	await assert.rejects(read.continueRevert(root, guard), /没有.*改动/);
	await read.abortRevert(root, guard);
});

it("validates patch/revert routes and exposes conflict continue/abort through HTTP", async () => {
	const {default: Fastify} = await import("fastify");
	const {ensureVaultDb, closeVaultDb} = await import("../src/utils/vaultDb.js");
	const {gitRoutes} = await import("../src/routes/git.js");
	const previousDir = process.env.SQLITE_DIR;
	process.env.SQLITE_DIR = path.join(root, "..", path.basename(root) + "-db");
	const app = Fastify();
	try {
		ensureVaultDb(); await app.register(gitRoutes);
		const id = (await app.inject({method: "POST", url: "/repos", payload: {path: root}})).json().result.id;
		const target = commit("changed\n"); commit("later\n");
		const guard = {...expected(), commit: target};
		assert.equal((await app.inject({method: "GET", url: `/repos/${id}/commits/${target}/patch`})).json().code, 200);
		assert.equal((await app.inject({method: "GET", url: `/repos/${id}/commits/invalid/patch`})).json().code, 400);
		assert.equal((await app.inject({method: "GET", url: `/repos/${id}/commits/${target}/patch?worktree=${encodeURIComponent(os.tmpdir())}`})).json().code, 400);
		assert.equal((await app.inject({method: "POST", url: `/repos/${id}/revert`, payload: {hash: target}})).json().code, 400);
		assert.equal((await app.inject({method: "POST", url: `/repos/${id}/revert`, payload: {hash: target, ...guard, branch: "wrong"}})).json().code, 409);
		const reverted = (await app.inject({method: "POST", url: `/repos/${id}/revert`, payload: {hash: target, ...guard}})).json();
		assert.equal(reverted.result.status, "conflicts");
		assert.equal((await app.inject({method: "POST", url: `/repos/${id}/revert/continue`, payload: guard})).json().code, 400);
		assert.equal((await app.inject({method: "POST", url: `/repos/${id}/revert/abort`, payload: guard})).json().code, 200);
		assert.equal(git("status", "--porcelain"), "");
	} finally {
		await app.close(); closeVaultDb();
		fs.rmSync(process.env.SQLITE_DIR!, {recursive: true, force: true});
		if (previousDir === undefined) delete process.env.SQLITE_DIR; else process.env.SQLITE_DIR = previousDir;
	}
});
