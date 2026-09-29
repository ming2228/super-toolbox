import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {branchLabel, nextSkip, showWorktreeSelect} from "./gitLogModel.ts";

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

	it("pages 200 commits at a time", () => {
		assert.equal(nextSkip(0, true), 200);
		assert.equal(nextSkip(200, false), null);
	});
});
