import {beforeEach, afterEach, it} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as read from "../src/utils/git/read.js";

let root: string;
function git(...args: string[]) {
	return execFileSync("git", args, {cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
}
function commit(file: string, text: string) {
	fs.writeFileSync(path.join(root, file), text);
	git("add", ".");
	git("commit", "-m", file);
}
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "git-merge-"));
	git("init", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.invalid");
	commit("a.txt", "base\n");
	git("switch", "-c", "feature");
	commit("b.txt", "feature\n");
	git("switch", "main");
});
afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

it("merges the selected branch into the expected current branch without switching", async () => {
	const result = await read.mergeBranch(root, "feature", "main");
	assert.equal(result.status, "merged");
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(git("rev-parse", "HEAD"), git("rev-parse", "feature"));
	assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "feature\n");
});

it("creates a merge commit for diverged branches", async () => {
	commit("main.txt", "main\n");
	const mainHead = git("rev-parse", "HEAD");
	const featureHead = git("rev-parse", "feature");
	await read.mergeBranch(root, "feature", "main");
	assert.equal(git("rev-parse", "HEAD^1"), mainHead);
	assert.equal(git("rev-parse", "HEAD^2"), featureHead);
});

it("merges the local branch rather than a tag with the same name", async () => {
	git("tag", "feature", "main");
	assert.equal((await read.readBranches(root)).branches.includes("feature"), true);
	await read.mergeBranch(root, "feature", "main");
	assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "feature\n");
});

it("completes a normal merge even when repository options request squash without commit", async () => {
	commit("main.txt", "main\n");
	git("config", "branch.main.mergeoptions", "--squash --no-commit");
	const result = await read.mergeBranch(root, "feature", "main");
	assert.equal(result.status, "merged");
	assert.equal(git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);
	assert.equal(git("status", "--porcelain"), "");
});

it("refuses dirty worktrees and stale or invalid branch selections without changing HEAD", async () => {
	const before = git("rev-parse", "HEAD");
	fs.writeFileSync(path.join(root, "local.txt"), "keep me\n");
	await assert.rejects(read.mergeBranch(root, "feature", "main"), /未提交/);
	assert.equal(fs.readFileSync(path.join(root, "local.txt"), "utf8"), "keep me\n");
	fs.unlinkSync(path.join(root, "local.txt"));
	await assert.rejects(read.mergeBranch(root, "feature", "feature"), /当前分支/);
	await assert.rejects(read.mergeBranch(root, "main", "main"), /自身/);
	await assert.rejects(read.mergeBranch(root, "missing", "main"), /不存在/);
	await assert.rejects(read.mergeBranch(root, "--abort", "main"), /不合法/);
	git("checkout", "--detach");
	await assert.rejects(read.mergeBranch(root, "feature", "main"), /当前分支/);
	assert.equal(git("rev-parse", "HEAD"), before);
});

it("reports conflicts on reload, blocks accidental conflict commits, and can abort", async () => {
	git("switch", "feature");
	commit("a.txt", "feature change\n");
	git("switch", "main");
	commit("a.txt", "main change\n");
	const before = git("rev-parse", "HEAD");
	const result = await read.mergeBranch(root, "feature", "main");
	assert.equal(result.status, "conflicts");
	assert.deepEqual(result.merge?.conflicts, ["a.txt"]);
	assert.deepEqual((await read.readBranches(root)).merge?.conflicts, ["a.txt"]);
	await assert.rejects(read.commitWorkingChanges(root, "bad", ""), /冲突/);
	await assert.rejects(read.mergeBranch(root, "feature", "main"), /合并/);
	await read.abortMerge(root, "main");
	assert.equal(git("rev-parse", "HEAD"), before);
	assert.equal(git("status", "--porcelain"), "");
	assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "main change\n");
	assert.equal((await read.readBranches(root)).merge, undefined);
	await assert.rejects(read.abortMerge(root, "main"), /没有/);
});

it("allows committing a merge after conflicts are resolved and staged externally", async () => {
	git("switch", "feature");
	commit("a.txt", "feature\n");
	git("switch", "main");
	commit("a.txt", "main\n");
	await read.mergeBranch(root, "feature", "main");
	fs.writeFileSync(path.join(root, "a.txt"), "resolved\n");
	git("add", "a.txt");
	await read.commitWorkingChanges(root, "解决合并冲突", "");
	assert.equal(git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);
	assert.equal((await read.readBranches(root)).merge, undefined);
});

it("refuses committing unresolved index entries even without MERGE_HEAD", async () => {
	git("switch", "feature");
	commit("a.txt", "feature\n");
	git("switch", "main");
	commit("a.txt", "main\n");
	assert.throws(() => git("merge", "--squash", "feature"));
	assert.equal((await read.readBranches(root)).merge, undefined);
	await assert.rejects(read.commitWorkingChanges(root, "bad", ""), /冲突/);
});

it("exposes merge and abort endpoints with validated branch names and worktree scope", async () => {
	const {default: Fastify} = await import("fastify");
	const {ensureVaultDb, closeVaultDb} = await import("../src/utils/vaultDb.js");
	const {gitRoutes} = await import("../src/routes/git.js");
	process.env.SQLITE_DIR = path.join(root, ".sqlite-test");
	const app = Fastify();
	try {
		ensureVaultDb();
		await app.register(gitRoutes);
		const id = (await app.inject({method: "POST", url: "/repos", payload: {path: root}})).json().result.id;
		// 注册信息不应让工作目录变脏。
		fs.writeFileSync(path.join(root, ".gitignore"), ".sqlite-test/\n");
		git("add", ".gitignore");
		git("commit", "-m", "ignore test db");
		for (const payload of [{}, {branch: "feature"}, {branch: "--abort", targetBranch: "main"}]) {
			assert.equal((await app.inject({method: "POST", url: `/repos/${id}/merge`, payload})).json().code, 400);
		}
		const invalidScope = await app.inject({method: "POST", url: `/repos/${id}/merge?worktree=${encodeURIComponent(os.tmpdir())}`, payload: {branch: "feature", targetBranch: "main"}});
		assert.equal(invalidScope.json().code, 400);
		assert.equal((await app.inject({method: "POST", url: `/repos/${id}/merge/abort`, payload: {targetBranch: "main"}})).json().code, 400);
		const merged = (await app.inject({method: "POST", url: `/repos/${id}/merge`, payload: {branch: "feature", targetBranch: "main"}})).json();
		assert.equal(merged.code, 200);
		assert.equal(merged.result.status, "merged");
		assert.equal(merged.result.current, "main");
		assert.equal(fs.existsSync(path.join(root, "b.txt")), true);
	} finally {
		await app.close();
		closeVaultDb();
		delete process.env.SQLITE_DIR;
	}
});
