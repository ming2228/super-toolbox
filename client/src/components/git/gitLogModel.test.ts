import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {branchLabel, commitLaneLayout, diffLineKind, hunkSource, nextSkip, parseSideBySideDiff, showWorktreeSelect} from "./gitLogModel.ts";

describe("gitLogModel", () => {
	it("keeps ordinary lane spacing and fits even distant merge parents in the graph column", () => {
		const simple = commitLaneLayout([{lane:0, parentLanes:[0,1]}]);
		assert.deepEqual([simple.width,simple.x(0),simple.x(1)], [32,8,24]);
		for (const last of [5,24,199]) {
			const layout = commitLaneLayout([{lane:1,parentLanes:[1,last]}, {lane:0,parentLanes:[]}]);
			assert.ok(layout.width <= 80);
			assert.ok(layout.x(last) + layout.radius <= layout.width);
			assert.ok(layout.x(last-1) < layout.x(last));
		}
	});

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

	it("ignores content lines before the first hunk header", () => {
		const text = [
			"--- a/f.txt",
			"+++ b/f.txt",
			" stray",
			"+early",
			"@@ -1,1 +1,1 @@",
			" in-hunk"
		].join("\n");
		const diff = parseSideBySideDiff(text);
		assert.equal(diff.rows.length, 1);
		assert.equal(diff.rows[0].hunkId, 0);
		assert.equal(diff.rows[0].left?.text, "in-hunk");
		assert.equal(diff.rows[0].right?.text, "in-hunk");
	});

	it("unquotes C-style Git paths so a quoted .kt file keeps its extension", () => {
		const text = [
			'--- "a/\\344\\275\\240.kt"',
			'+++ "b/\\344\\275\\240.kt"',
			"@@ -1,1 +1,1 @@",
			" fun"
		].join("\n");
		const diff = parseSideBySideDiff(text);
		assert.equal(diff.beforePath?.endsWith(".kt"), true);
		assert.equal(diff.afterPath?.endsWith(".kt"), true);
		assert.equal(diff.beforePath?.includes('"'), false);
		assert.equal(diff.afterPath?.endsWith('kt"'), false);
	});

	it("keeps hunk text inside one @@ block", () => {
		const text = [
			"--- a/A.kt",
			"+++ b/A.kt",
			"@@ -1,2 +1,2 @@",
			" stay",
			"-old",
			"+new",
			"@@ -20,1 +20,1 @@",
			"-tail"
		].join("\n");
		const diff = parseSideBySideDiff(text);
		assert.equal(diff.rows[0].hunkId, 0);
		assert.equal(diff.rows[1].hunkId, 0);
		assert.equal(diff.rows[2].hunkId, 1);
		assert.equal(hunkSource(diff.rows, 0, "left"), "stay\nold");
		assert.equal(hunkSource(diff.rows, 0, "right"), "stay\nnew");
		assert.equal(hunkSource(diff.rows, 1, "left"), "tail");
		assert.equal(hunkSource(diff.rows, 1, "right"), "");
	});
	it("preserves content resembling file headers inside hunks", () => {
		for (const text of [
			["--- a/f.txt", "+++ b/f.txt", "@@ -1,2 +1,2 @@", "--- old", "+++ new", " tail"],
			["--- a/f.txt", "+++ b/f.txt", "@@ -1,2 +1,2 @@", " keep", "--- old", "+++ new"]
		]) {
			const diff = parseSideBySideDiff(text.join("\n"));
			assert.equal(diff.beforePath, "f.txt");
			assert.equal(diff.afterPath, "f.txt");
			const row = diff.rows.find((r) => r.changeId !== null);
			assert.equal(row?.left?.text, "-- old");
			assert.equal(row?.right?.text, "++ new");
			assert.equal(row?.left?.lineNo, text[3] === " keep" ? 2 : 1);
		}
	});

});
