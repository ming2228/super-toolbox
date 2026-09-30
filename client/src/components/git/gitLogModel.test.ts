import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {branchLabel, diffLineKind, nextSkip, parseSideBySideDiff, showWorktreeSelect} from "./gitLogModel.ts";

describe("gitLogModel", () => {
	it("hides the worktree select unless there are several", () => {
		assert.equal(showWorktreeSelect(0), false);
		assert.equal(showWorktreeSelect(1), false);
		assert.equal(showWorktreeSelect(2), true);
	});

	it("shows the short hash when HEAD is detached", () => {
		assert.equal(branchLabel({detached: true, branch: null, shortHash: "abc1234"}), "abc1234");
		assert.equal(branchLabel({detached: false, branch: "main", shortHash: "abc1234"}), "main");
	});

	it("colors diff lines without treating file headers as additions", () => {
		assert.equal(diffLineKind("+++ b/a.txt"), "meta");
		assert.equal(diffLineKind("--- a/a.txt"), "meta");
		assert.equal(diffLineKind("@@ -1 +1 @@"), "hunk");
		assert.equal(diffLineKind("+added"), "add");
		assert.equal(diffLineKind("-removed"), "del");
		assert.equal(diffLineKind(" context"), "context");
	});

	it("aligns a unified diff into side-by-side change blocks", () => {
		const text = [
			"diff --git a/a.txt b/a.txt",
			"index 111..222 100644",
			"--- a/a.txt",
			"+++ b/a.txt",
			"@@ -1,4 +1,5 @@",
			" keep",
			"-old",
			"+new",
			"+extra",
			" tail"
		].join("\n");
		const diff = parseSideBySideDiff(text);
		assert.equal(diff.beforePath, "a.txt");
		assert.equal(diff.afterPath, "a.txt");
		assert.equal(diff.rows[0].changeId, null);
		assert.equal(diff.rows[0].left?.text, "keep");
		assert.equal(diff.rows[0].left?.lineNo, 1);
		assert.equal(diff.rows[0].right?.lineNo, 1);
		assert.equal(diff.rows[1].changeId, diff.rows[2].changeId);
		assert.notEqual(diff.rows[1].changeId, null);
		assert.equal(diff.rows[1].left?.text, "old");
		assert.equal(diff.rows[1].left?.lineNo, 2);
		assert.equal(diff.rows[1].right?.text, "new");
		assert.equal(diff.rows[2].left, null);
		assert.equal(diff.rows[2].right?.text, "extra");
		assert.equal(diff.rows[2].right?.lineNo, 3);
		assert.equal(diff.rows[3].left?.text, "tail");
		assert.equal(diff.rows[3].left?.lineNo, 3);
		assert.equal(diff.rows[3].right?.lineNo, 4);
		assert.equal(diff.rows[3].changeId, null);
	});

	it("splits adjacent replacements into separate blocks", () => {
		const text = ["@@ -10,2 +20,2 @@", "-a", "+b", "-c", "+d"].join("\n");
		const diff = parseSideBySideDiff(text);
		assert.equal(diff.rows.length, 2);
		assert.equal(diff.rows[0].left?.lineNo, 10);
		assert.equal(diff.rows[0].right?.lineNo, 20);
		assert.equal(diff.rows[0].left?.text, "a");
		assert.equal(diff.rows[0].right?.text, "b");
		assert.notEqual(diff.rows[0].changeId, diff.rows[1].changeId);
		assert.equal(diff.rows[1].left?.text, "c");
		assert.equal(diff.rows[1].right?.text, "d");
	});

	it("pages 200 commits at a time", () => {
		assert.equal(nextSkip(0, true), 200);
		assert.equal(nextSkip(200, false), null);
	});
});
