import {test} from "node:test";
import assert from "node:assert/strict";
import {changedParts, pendingTarget, retainChecked, sharedPushState} from "./gitRefresh.ts";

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

test("one upstream snapshot drives counts, filtered rows and details across pages", () => {
	const hashes = Array.from({length: 205}, (_, i) => String(i));
	const snapshot = sharedPushState({upstream:"origin/main", counts:{ahead:0, behind:3}, unpushedHashes:hashes});
	assert.deepEqual(snapshot.counts, {ahead:205, behind:3});
	assert.equal(pendingTarget(snapshot, {hash:"0"}), "origin/main");
	assert.equal(pendingTarget(snapshot, {hash:"204"}), "origin/main");
	assert.equal(pendingTarget(snapshot, {hash:"other", unpushedTo:"stale"}), undefined);
	const pushed = sharedPushState({...snapshot, unpushedHashes:[]});
	assert.equal(pushed.counts?.ahead, 0);
	assert.equal(pendingTarget(pushed, {hash:"0", unpushedTo:"origin/main"}), undefined);
});

test("old servers retain row annotations, missing upstream has no count", () => {
	const old = sharedPushState({upstream:"origin/main", counts:{ahead:1, behind:0}});
	assert.equal(pendingTarget(old, {hash:"abc", unpushedTo:"origin/main"}), "origin/main");
	const unpublished = sharedPushState({upstream:"", counts:null, unpushedHashes:[], pushNotice:"未发布"});
	assert.equal(unpublished.counts, null);
	assert.equal(unpublished.pushNotice, "未发布");
});
