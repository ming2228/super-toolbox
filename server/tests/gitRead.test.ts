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

	it("keeps the main worktree when a linked worktree is prunable", async () => {
		const root = path.join(tmp, "repo");
		const linked = path.join(tmp, "linked");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		fs.writeFileSync(path.join(root, "a.txt"), "one\n", "utf8");
		git(root, ["add", "a.txt"]);
		git(root, ["-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-m", "first"]);
		git(root, ["worktree", "add", "-b", "linked", linked]);
		fs.rmSync(linked, {recursive: true, force: true});

		const read = await import("../src/utils/git/read.ts");
		const overview = await read.readOverview(root);

		assert.equal(overview.worktrees.length, 1);
		assert.equal(overview.worktrees[0].path, fs.realpathSync.native(root));
		assert.equal(overview.worktrees[0].branch, "main");
	});

	it("reads first-parent files and diffs from merge commits", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		fs.writeFileSync(path.join(root, "base.txt"), "base\n", "utf8");
		git(root, ["add", "base.txt"]);
		git(root, ["-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-m", "base"]);
		git(root, ["checkout", "-b", "feature"]);
		fs.writeFileSync(path.join(root, "feature.txt"), "from feature\n", "utf8");
		git(root, ["add", "feature.txt"]);
		git(root, ["-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-m", "feature"]);
		git(root, ["checkout", "main"]);
		fs.writeFileSync(path.join(root, "main.txt"), "from main\n", "utf8");
		git(root, ["add", "main.txt"]);
		git(root, ["-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-m", "main"]);
		git(root, [
			"-c", "user.email=t@example.com", "-c", "user.name=Test",
			"merge", "--no-ff", "feature", "-m", "merge feature"
		]);
		const hash = execFileSync("git", ["rev-parse", "HEAD"], {cwd: root, encoding: "utf8"}).trim();

		const read = await import("../src/utils/git/read.ts");
		const files = await read.readCommitFiles(root, hash);
		const diff = await read.readFileDiff(root, hash, "feature.txt");

		assert.deepEqual(files, [{path: "feature.txt", status: "A"}]);
		assert.match(diff, /from feature/);
	});

	it("lists local branches, working tree edits, and switches the checked out branch", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		git(root, ["config", "user.email", "t@example.com"]);
		git(root, ["config", "user.name", "Test"]);
		fs.writeFileSync(path.join(root, "a.txt"), "one\n");
		git(root, ["add", "a.txt"]);
		git(root, ["commit", "-m", "first"]);
		git(root, ["checkout", "-b", "feature"]);
		fs.writeFileSync(path.join(root, "feature.txt"), "feature\n");
		git(root, ["add", "feature.txt"]);
		git(root, ["commit", "-m", "feature"]);
		git(root, ["checkout", "main"]);
		fs.writeFileSync(path.join(root, "a.txt"), "changed\n");
		fs.writeFileSync(path.join(root, "new.txt"), "untracked\n");

		const read = await import("../src/utils/git/read.ts");
		const before = await read.readBranches(root);
		assert.equal(before.current, "main");
		assert.equal(before.detached, false);
		assert.deepEqual(before.branches.sort(), ["feature", "main"]);

		const files = await read.readWorkingFiles(root);
		assert.equal(files.some((file) => file.path === "a.txt" && file.status === "M"), true);
		assert.equal(files.some((file) => file.path === "new.txt" && file.status === "A"), true);
		const diff = await read.readWorkingDiff(root, "a.txt");
		assert.match(diff, /changed/);
		const added = await read.readWorkingDiff(root, "new.txt");
		assert.match(added, /untracked/);

		const after = await read.switchBranch(root, "feature");
		assert.equal(after.current, "feature");
		assert.equal(execFileSync("git", ["branch", "--show-current"], {cwd: root, encoding: "utf8"}).trim(), "feature");

		await assert.rejects(read.switchBranch(root, "--output=/tmp/x"), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			return true;
		});
		await assert.rejects(read.switchBranch(root, "missing"), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			return true;
		});

		const committed = await read.commitWorkingChanges(root, "修复下载", "补上临时目录清理");
		assert.match(committed.hash, /^[0-9a-f]{40}$/i);
		const message = execFileSync("git", ["log", "-1", "--format=%B"], {cwd: root, encoding: "utf8"}).replace(/\r\n/g, "\n").trim();
		assert.equal(message, "修复下载\n\n补上临时目录清理");
		const logged = await read.readLog(root, {all: false, skip: 0});
		assert.equal(logged.commits[0].subject, "修复下载");
		assert.equal(logged.commits[0].body, "补上临时目录清理");
		assert.deepEqual(await read.readWorkingFiles(root), []);
		const names = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {cwd: root, encoding: "utf8"});
		assert.match(names, /a\.txt/);
		assert.match(names, /new\.txt/);
		await assert.rejects(read.commitWorkingChanges(root, "  ", ""), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			assert.equal(err.message, "标题不能为空");
			return true;
		});
		await assert.rejects(read.commitWorkingChanges(root, "再次提交", ""), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			assert.equal(err.message, "没有可提交的修改");
			return true;
		});
	});
	it("roundtrips Unicode, tabs and newlines in historical file paths", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		const names = ["中文.txt", "with\ttab.txt", "with\nnewline.txt"];
		for (const name of names) fs.writeFileSync(path.join(root, name), "original content\n");
		git(root, ["add", "."]);
		git(root, ["-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-m", "paths"]);
		const read = await import("../src/utils/git/read.ts");
		const page = await read.readLog(root, {all: false, skip: 0});
		const files = await read.readCommitFiles(root, page.commits[0].hash);
		assert.deepEqual(files.map((f) => f.path).sort(), names.sort());
		for (const file of files) assert.match(await read.readFileDiff(root, page.commits[0].hash, file.path), /original content/);
	});

	it("shows the original and new paths in working and historical rename diffs", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		git(root, ["config", "user.email", "t@example.com"]);
		git(root, ["config", "user.name", "Test"]);
		fs.writeFileSync(path.join(root, "old.txt"), "rename content\n");
		git(root, ["add", "."]);
		git(root, ["commit", "-m", "initial"]);
		git(root, ["mv", "old.txt", "new.txt"]);
		const read = await import("../src/utils/git/read.ts");
		assert.deepEqual(await read.readWorkingFiles(root), [{path: "new.txt", status: "R", oldPath: "old.txt"}]);
		const diff = await read.readWorkingDiff(root, "new.txt");
		assert.match(diff, /rename from old.txt/);
		assert.match(diff, /rename to new.txt/);
		assert.doesNotMatch(diff, /new file mode|deleted file mode/);
		const {hash} = await read.commitWorkingChanges(root, "rename", "");
		const historical = await read.readFileDiff(root, hash, "new.txt");
		assert.match(historical, /rename from old.txt/);
		assert.match(historical, /rename to new.txt/);
	});

	it("shows untracked symlink targets without reading external content, including broken links", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(root);
		git(root, ["init", "-b", "main"]);
		const outside = path.join(tmp, "outside.txt");
		fs.writeFileSync(outside, "PRIVATE_TARGET_CONTENT");
		fs.symlinkSync(outside, path.join(root, "link.txt"));
		const read = await import("../src/utils/git/read.ts");
		const diff = await read.readWorkingDiff(root, "link.txt");
		assert.doesNotMatch(diff, /PRIVATE_TARGET_CONTENT/);
		assert.match(diff, /outside.txt/);
		fs.unlinkSync(outside);
		assert.match(await read.readWorkingDiff(root, "link.txt"), /outside.txt/);
	});

	it("rejects files reached through a directory symlink outside the repository", async () => {
		const root = path.join(tmp, "repo");
		const outside = path.join(tmp, "outside");
		fs.mkdirSync(root);
		fs.mkdirSync(outside);
		git(root, ["init", "-b", "main"]);
		fs.writeFileSync(path.join(outside, "secret.txt"), "PRIVATE_TARGET_CONTENT");
		fs.symlinkSync(outside, path.join(root, "linked-dir"));
		const read = await import("../src/utils/git/read.ts");
		await assert.rejects(read.readWorkingDiff(root, "linked-dir/secret.txt"), (err: Error & {statusCode?: number}) => {
			assert.equal(err.statusCode, 400);
			return true;
		});
	});

	it("keeps deletion diffs when the whole parent directory was removed", async () => {
		const root = path.join(tmp, "repo");
		fs.mkdirSync(path.join(root, "nested"), {recursive: true});
		git(root, ["init", "-b", "main"]);
		fs.writeFileSync(path.join(root, "nested/a.txt"), "deleted content\n");
		git(root, ["add", "."]);
		git(root, ["-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-m", "initial"]);
		fs.rmSync(path.join(root, "nested"), {recursive: true});
		const read = await import("../src/utils/git/read.ts");
		assert.match(await read.readWorkingDiff(root, "nested/a.txt"), /-deleted content/);
	});

});
