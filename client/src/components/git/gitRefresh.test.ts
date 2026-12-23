import {test} from "node:test";
import assert from "node:assert/strict";
import {changedParts, retainChecked} from "./gitRefresh.ts";

test("refresh only panels affected by external changes", () => {
	const base = {refs: "r", worktree: "w", stash: "s"};
	assert.deepEqual(changedParts(base, base), {refs: false, workspace: false, stash: false});
	assert.deepEqual(changedParts(base, {...base, worktree:"edit"}), {refs: false, workspace: true, stash: false});
	assert.deepEqual(changedParts(base, {...base, refs:"commit"}), {refs: true, workspace: true, stash: false});
	assert.deepEqual(changedParts(base, {...base, stash:"pop"}), {refs: false, workspace: false, stash: true});
});

test("preserve valid checks without checking newly staged files", () => {
	const files = [{path:"a", staged:true}, {path:"b", staged:false}, {path:"new", staged:true}];
	assert.deepEqual(retainChecked(files, false, ["a","b","gone"]), ["a","b"]);
	assert.deepEqual(retainChecked(files, true, ["a","b","gone"]), ["a"]);
	assert.deepEqual(retainChecked(files, false, []), []);
});
