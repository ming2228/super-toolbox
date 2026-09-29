import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import {execFileSync} from "node:child_process";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "git-read-"));
});

afterEach(() => {
	fs.rmSync(tmp, {recursive: true, force: true});
});

function git(cwd: string, args: string[]) {
	execFileSync("git", args, {cwd});
}

describe("git read", () => {
	it("lists the current branch, one commit, and a unified diff", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		git(root, ["config", "user.email", "t@example.com"]);
		git(root, ["config", "user.name", "Test"]);
		fs.writeFileSync(path.join(root, "a.txt"), "one\n");
		git(root, ["add", "a.txt"]);
		git(root, ["commit", "-m", "first"]);
		const read = await import("../src/utils/git/read.ts");
		const overview = await read.readOverview(root);
		assert.equal(overview.degraded, false);
		assert.equal(overview.worktrees.length, 1);
		assert.equal(overview.worktrees[0].branch, "main");
		const page = await read.readLog(root, {all: false, skip: 0});
		assert.equal(page.commits.length, 1);
		assert.equal(page.commits[0].subject, "first");
		assert.equal(page.hasMore, false);
		const files = await read.readCommitFiles(root, page.commits[0].hash);
		assert.equal(files.some((f) => f.path === "a.txt" && f.status === "A"), true);
		const diff = await read.readFileDiff(root, page.commits[0].hash, "a.txt");
		assert.match(diff, /one/);
	});

	it("rejects a file path that escapes the repository", async () => {
		const read = await import("../src/utils/git/read.ts");
		await assert.rejects(read.readFileDiff("/tmp", "abc1234", "../x"), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			return true;
		});
	});

	it("rejects a commit hash that looks like a git option", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		git(root, ["config", "user.email", "t@example.com"]);
		git(root, ["config", "user.name", "Test"]);
		fs.writeFileSync(path.join(root, "a.txt"), "one\n");
		git(root, ["add", "a.txt"]);
		git(root, ["commit", "-m", "first"]);
		const evil = "--output=/tmp/x";
		assert.equal(fs.existsSync("/tmp/x"), false);
		const read = await import("../src/utils/git/read.ts");
		await assert.rejects(read.readFileDiff(root, evil, "a.txt"), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			assert.match(err.message, /提交哈希不合法/);
			return true;
		});
		assert.equal(fs.existsSync("/tmp/x"), false);
	});

	it("returns empty overview and log for a repository with no commits", async () => {
		const root = path.join(tmp, "empty");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		const read = await import("../src/utils/git/read.ts");
		const overview = await read.readOverview(root);
		assert.equal(overview.worktrees.length, 1);
		assert.equal(overview.worktrees[0].shortHash, "");
		assert.equal(overview.worktrees[0].branch, null);
		assert.equal(overview.worktrees[0].detached, true);
		const page = await read.readLog(root, {all: false, skip: 0});
		assert.deepEqual(page, {commits: [], hasMore: false});
	});
});
