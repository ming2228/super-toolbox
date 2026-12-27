import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {parseGitLog, parseNameStatus, parseStatusPorcelain, parseWorktreeList} from "../core/utils/git/parse.ts";
import {layoutCommitGraph} from "../core/utils/git/graph.ts";

const RS = "\x1e";
const US = "\x1f";

describe("git parse", () => {
	it("parses log records and name-status including renames", () => {
		const log = [`aaa`, `bbb ccc`, `Ann`, `2026-09-29T00:00:00+08:00`, `HEAD -> main, origin/main`, `subject one`, `first line\nsecond line`].join(US) + RS;
		const rows = parseGitLog(log);
		assert.equal(rows.length, 1);
		assert.deepEqual(rows[0].parents, ["bbb", "ccc"]);
		assert.deepEqual(rows[0].refs, ["HEAD -> main", "origin/main"]);
		assert.equal(rows[0].subject, "subject one");
		assert.equal(rows[0].body, "first line\nsecond line");
		const files = parseNameStatus("M\0src/a.ts\0R100\0old.ts\0new.ts\0");
		assert.deepEqual(files, [
			{path: "src/a.ts", status: "M"},
			{path: "new.ts", status: "R", oldPath: "old.ts"}
		]);
	});

	it("keeps file type changes alongside regular changes", () => {
		assert.deepEqual(parseNameStatus("T\0a link\0M\0src/a.ts\0"), [
			{path: "a link", status: "T"},
			{path: "src/a.ts", status: "M"}
		]);
	});

	it("parses working tree status, including renames and untracked paths", () => {
		const text = [" M src/a.ts", "?? new file.txt", "R  new.ts", "old.ts", "D  gone.txt", "A  added.txt"].join("\0") + "\0";
		assert.deepEqual(parseStatusPorcelain(text), [
			{path: "src/a.ts", status: "M"},
			{path: "new file.txt", status: "A"},
			{path: "new.ts", status: "R", oldPath: "old.ts"},
			{path: "gone.txt", status: "D"},
			{path: "added.txt", status: "A"}
		]);
	});

	it("parses porcelain worktrees and marks detached HEAD", () => {
		const text = [
			"worktree /repo",
			"HEAD abc",
			"branch refs/heads/main",
			"",
			"worktree /repo-b",
			"HEAD def",
			"detached",
			""
		].join("\n");
		const list = parseWorktreeList(text);
		assert.equal(list[0].branch, "main");
		assert.equal(list[0].detached, false);
		assert.equal(list[1].detached, true);
		assert.equal(list[1].branch, null);
	});

	it("keeps the first parent in the commit lane and opens a lane for the second parent", () => {
		const rows = layoutCommitGraph([
			{hash: "m", parents: ["a", "b"], author: "", date: "", subject: "merge", body: "", refs: []},
			{hash: "a", parents: [], author: "", date: "", subject: "a", body: "", refs: []},
			{hash: "b", parents: [], author: "", date: "", subject: "b", body: "", refs: []}
		]);
		assert.equal(rows[0].lane, 0);
		assert.equal(rows[1].lane, 0);
		assert.equal(rows[2].lane, 1);
	});

	it("joins a shared ancestor into the lane that already holds it", () => {
		const rows = layoutCommitGraph([
			{hash: "m", parents: ["a", "c"], author: "", date: "", subject: "merge", body: "", refs: []},
			{hash: "a", parents: ["b"], author: "", date: "", subject: "a", body: "", refs: []},
			{hash: "c", parents: ["b"], author: "", date: "", subject: "c", body: "", refs: []},
			{hash: "b", parents: [], author: "", date: "", subject: "b", body: "", refs: []},
		]);
		assert.equal(rows[0].lane, 0);
		assert.deepEqual(rows[0].parentLanes, [0, 1]);
		assert.equal(rows[0].incoming, false);
		assert.equal(rows[1].incoming, true);
		assert.deepEqual(rows[1].through, [1]);
		assert.deepEqual(rows[2].through, [0]);
		assert.deepEqual(rows[3].through, []);
		assert.equal(rows[1].lane, 0);
		assert.deepEqual(rows[1].parentLanes, [0]);
		assert.equal(rows[2].lane, 1);
		assert.deepEqual(rows[2].parentLanes, [0]);
		assert.equal(rows[3].lane, 0);
		assert.deepEqual(rows[3].parentLanes, []);
	});
});
