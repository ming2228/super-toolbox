import {test} from "node:test";
import assert from "node:assert/strict";
import {fetchOthers, transferBody, transferTargets} from "./gitTransfer.ts";

const state = {head: "abc", current: "local", upstream: "origin/topic/test", pushRemote: "mirror",
	remotes: [{name: "origin", url: "one"}, {name: "mirror", url: "two"}], counts: null,
	branches: [{remote: "origin", branch: "topic/test", hash: "abc"}]};

test("different push remote uses local name without changing the upstream", () => {
	const {push, pull} = transferTargets(state);
	assert.equal(pull?.ref, "origin/topic/test");
	assert.equal(pull?.cached, true);
	assert.equal(push?.ref, "mirror/local");
	assert.deepEqual(transferBody(state, push!, true), {current: "local", head: "abc", remote: "mirror",
		url: "two", branch: "local", confirm: "mirror/local", temporary: true});
	assert.equal(transferTargets({...state, pushRemote:"gone"}).push, undefined);
	assert.equal(transferTargets({...state, pushRemote:null}).push, undefined);
	assert.equal(transferTargets({...state, pushRemote:""}).push?.ref, pull?.ref);
});
test("fetch all continues after a failed mirror and skips the source fetched by pull", async () => {
	const seen: string[] = [];
	const warnings = await fetchOthers([...state.remotes, {name:"backup",url:"three"}], "origin", async item => {
		seen.push(item.name);
		return {success:item.name !== "mirror", message:"failed"};
	});
	assert.deepEqual(seen, ["mirror", "backup"]);
	assert.deepEqual(warnings, ["mirror · failed"]);
});
test("an untracked branch never chooses a random remote", () => {
	const {pull, push} = transferTargets({...state, upstream:"",pushRemote:"",
		remotes:[state.remotes[1], {name:"backup",url:"three"}]});
	assert.equal(pull, undefined);
	assert.equal(push, undefined);
});
