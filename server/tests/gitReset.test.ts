import {afterEach, beforeEach, it} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import * as read from "../src/utils/git/read.js";

let root: string, first: string, tip: string;
function git(...args: string[]) {return execFileSync("git", args, {cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();}
function guard() {return {branch: "main", head: tip};}
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "git-reset-"));
	git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
	fs.writeFileSync(path.join(root, "a.txt"), "base\n"); git("add", "."); git("commit", "-m", "base"); first = git("rev-parse", "HEAD");
	fs.writeFileSync(path.join(root, "a.txt"), "committed\n"); git("add", "."); git("commit", "-m", "changed"); tip = git("rev-parse", "HEAD");
});
afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

it("soft moves only the branch and retains the index and unstaged edits", async () => {
	fs.writeFileSync(path.join(root, "a.txt"), "local\n");
	const state = await read.resetBranch(root, first, "soft", guard());
	assert.equal(state.head, first);
	assert.equal(git("show", ":a.txt"), "committed");
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "local\n");
	assert.equal(git("rev-parse", "ORIG_HEAD"), tip);
	assert.equal(git("rev-parse", "main"), first);
});

it("mixed resets the index and preserves file contents as unstaged changes", async () => {
	fs.writeFileSync(path.join(root, "a.txt"), "local\n");
	fs.writeFileSync(path.join(root, "new.txt"), "new\n"); git("add", "new.txt");
	await read.resetBranch(root, first, "mixed", guard());
	assert.equal(git("diff", "--cached", "--name-only"), "");
	assert.equal(git("show", ":a.txt"), "base");
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "local\n");
	assert.equal(fs.readFileSync(path.join(root, "new.txt"), "utf8"), "new\n");
	assert.match(git("status", "--porcelain"), /\?\? new.txt/);
});

it("hard requires explicit discard confirmation before restoring tracked files", async () => {
	fs.writeFileSync(path.join(root, "a.txt"), "local\n");
	await assert.rejects(read.resetBranch(root, first, "hard", guard()), /确认/);
	assert.equal(git("rev-parse", "HEAD"), tip);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "local\n");
	fs.writeFileSync(path.join(root, "keep.txt"), "untracked\n");
	await read.resetBranch(root, first, "hard", guard(), true);
	assert.equal(git("rev-parse", "HEAD"), first);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "base\n");
	assert.equal(fs.readFileSync(path.join(root, "keep.txt"), "utf8"), "untracked\n");
});

it("rejects stale, invalid or detached requests before changing branch/index/files", async () => {
	await assert.rejects(read.resetBranch(root, first, "bad" as never, guard()), /模式/);
	await assert.rejects(read.resetBranch(root, "--hard", "mixed", guard()), /哈希/);
	await assert.rejects(read.resetBranch(root, first, "mixed", {...guard(), head: first}), /变化/);
	await assert.rejects(read.resetBranch(root, first, "mixed", {...guard(), branch: "wrong"}), /分支/);
	await assert.rejects(read.resetBranch(root, first, "mixed", undefined as never), /必填/);
	assert.equal(git("rev-parse", "HEAD"), tip);
	git("checkout", "--detach");
	await assert.rejects(read.resetBranch(root, first, "mixed", guard()), /分支/);
});

it("preserves ignored files that obstruct paths restored by hard reset", async () => {
	git("rm", "a.txt"); git("commit", "-m", "delete"); tip = git("rev-parse", "HEAD");
	fs.appendFileSync(path.join(root, ".git/info/exclude"), "\na.txt\n");
	fs.writeFileSync(path.join(root, "a.txt"), "local secret\n");
	await assert.rejects(read.resetBranch(root, first, "hard", guard(), true), /本地文件/);
	assert.equal(git("rev-parse", "HEAD"), tip);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "local secret\n");
	fs.mkdirSync(path.join(root, "subdir"));
	await assert.rejects(read.resetBranch(root, first, "hard", guard(), true, path.join(root, "subdir")), /本地文件/);
});

it("allows tracked directory-to-file changes but preserves ignored children inside the directory", async () => {
	fs.unlinkSync(path.join(root, "a.txt")); fs.mkdirSync(path.join(root, "a.txt")); fs.writeFileSync(path.join(root, "a.txt/child"), "tracked\n");
	git("add", "-A"); git("commit", "-m", "directory"); tip = git("rev-parse", "HEAD");
	fs.appendFileSync(path.join(root, ".git/info/exclude"), "\na.txt/local\n");
	fs.writeFileSync(path.join(root, "a.txt/local"), "keep\n");
	await assert.rejects(read.resetBranch(root, first, "hard", guard(), true), /本地文件/);
	assert.equal(fs.readFileSync(path.join(root, "a.txt/local"), "utf8"), "keep\n");
	fs.unlinkSync(path.join(root, "a.txt/local"));
	await read.resetBranch(root, first, "hard", guard(), true);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "base\n");
});

it("protects local children when an index-tracked file has been replaced with a directory", async () => {
	fs.unlinkSync(path.join(root, "a.txt")); fs.mkdirSync(path.join(root, "a.txt"));
	fs.appendFileSync(path.join(root, ".git/info/exclude"), "\na.txt/secret\n");
	fs.writeFileSync(path.join(root, "a.txt/secret"), "keep me\n");
	await assert.rejects(read.resetBranch(root, first, "hard", guard(), true), /本地文件/);
	assert.equal(git("rev-parse", "HEAD"), tip);
	assert.equal(fs.readFileSync(path.join(root, "a.txt/secret"), "utf8"), "keep me\n");
	fs.unlinkSync(path.join(root, "a.txt/secret"));
	await read.resetBranch(root, first, "hard", guard(), true);
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "base\n");
});

it("restores a tracked file back to a directory without following its old path", async () => {
	fs.unlinkSync(path.join(root, "a.txt")); fs.mkdirSync(path.join(root, "a.txt"));
	fs.writeFileSync(path.join(root, "a.txt/child"), "nested\n"); git("add", "-A"); git("commit", "-m", "directory");
	const directoryCommit = git("rev-parse", "HEAD");
	git("rm", "-r", "a.txt"); fs.writeFileSync(path.join(root, "a.txt"), "file\n"); git("add", "-A"); git("commit", "-m", "file"); tip = git("rev-parse", "HEAD");
	await read.resetBranch(root, directoryCommit, "hard", guard(), true);
	assert.equal(fs.readFileSync(path.join(root, "a.txt/child"), "utf8"), "nested\n");
});

it("blocks resets during unfinished Git operations and rejects unrelated worktrees", async () => {
	git("switch", "-c", "feature", first); fs.writeFileSync(path.join(root, "a.txt"), "feature\n"); git("add", "."); git("commit", "-m", "feature"); git("switch", "main");
	assert.throws(() => git("merge", "feature"));
	await assert.rejects(read.resetBranch(root, first, "hard", guard(), true), /进行中/);
	assert.equal(fs.existsSync(path.join(root, ".git/MERGE_HEAD")), true);
	git("merge", "--abort");
	await assert.rejects(read.resetBranch(root, first, "mixed", guard(), false, os.tmpdir()), /Git|git|worktree/);
});

it("validates HTTP mode/confirmation/scope and preserves other branches", async () => {
	const {default: Fastify} = await import("fastify");
	const {ensureVaultDb, closeVaultDb} = await import("../src/utils/vaultDb.js");
	const {gitRoutes} = await import("../src/routes/git.js");
	const previousDir = process.env.SQLITE_DIR;
	const dbDir = root + "-db";
	process.env.SQLITE_DIR = dbDir;
	const app = Fastify();
	try {
		ensureVaultDb(); await app.register(gitRoutes);
		const id = (await app.inject({method: "POST", url: "/repos", payload: {path: root}})).json().result.id;
		git("branch", "keep", tip);
		for (const payload of [{}, {hash: first, mode: "bad", ...guard()}, {hash: first, mode: "hard", ...guard()}, {hash: first, mode: "hard", discardChanges: "yes", ...guard()}]) {
			assert.equal((await app.inject({method: "POST", url: `/repos/${id}/reset`, payload})).json().code, 400);
		}
		assert.equal((await app.inject({method: "POST", url: `/repos/${id}/reset`, payload: {hash: first, mode: "mixed", ...guard(), head: first}})).json().code, 409);
		assert.equal((await app.inject({method: "POST", url: `/repos/${id}/reset?worktree=${encodeURIComponent(os.tmpdir())}`, payload: {hash: first, mode: "mixed", ...guard()}})).json().code, 400);
		const response = (await app.inject({method: "POST", url: `/repos/${id}/reset`, payload: {hash: first, mode: "mixed", ...guard()}})).json();
		assert.equal(response.code, 200);
		assert.equal(response.result.head, first);
		assert.equal(git("rev-parse", "keep"), tip);
		assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "committed\n");
	} finally {
		await app.close(); closeVaultDb(); fs.rmSync(dbDir, {recursive: true, force: true});
		if (previousDir === undefined) delete process.env.SQLITE_DIR; else process.env.SQLITE_DIR = previousDir;
	}
});
