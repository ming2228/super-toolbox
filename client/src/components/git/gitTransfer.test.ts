import {test} from "node:test";
import assert from "node:assert/strict";
import {fetchRemotes, promptQueue, transferBody, transferTargets} from "./gitTransfer.ts";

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
test("three concurrent fetches include the source once and tolerate failed mirrors", async () => {
	const remotes = ["a","b","c","d","origin","d"].map(name => ({name,url:name}));
	const seen: string[] = [];
	let active = 0, peak = 0;
	const {warnings,target} = await fetchRemotes(remotes, "origin", async (item, selected) => {
		seen.push(item.name);
		peak = Math.max(peak, ++active);
		await new Promise(resolve => setTimeout(resolve, 5));
		active--;
		if (item.name === "c") throw new Error("unavailable");
		if (item.name === "b") return undefined;
		return {success:item.name !== "a", message:"failed", result:selected ? {fetched:"tip"} : undefined};
	});
	assert.deepEqual(seen, ["origin","a","b","c","d"]);
	assert.equal(peak,3);
	assert.equal(active,0);
	assert.equal(target?.result?.fetched,"tip");
	assert.deepEqual(warnings, ["a · failed","b · 已取消抓取","c · 抓取请求失败"]);
});
test("fetch only has no merge target and a failed source cannot be replaced by a mirror", async () => {
	const all = await fetchRemotes(state.remotes,undefined, async () => ({success:true,message:""}));
	assert.equal(all.target,undefined);
	const pull = await fetchRemotes(state.remotes,"origin",async (_,selected) => ({success:!selected,message:"failed"}));
	assert.equal(pull.target?.success,false);
	assert.deepEqual(pull.warnings,[]);
});
test("only one credential dialog is open, even if the previous one was cancelled", async () => {
	const enqueue = promptQueue();
	const seen: number[] = [];
	let active = 0, peak = 0;
	const answers = await Promise.all([1,2,3].map(n => enqueue(async () => {
		seen.push(n);
		peak = Math.max(peak, ++active);
		await Promise.resolve();
		active--;
		return n === 2 ? undefined : n;
	})));
	assert.equal(peak,1);
	assert.deepEqual(seen,[1,2,3]);
	assert.deepEqual(answers,[1,undefined,3]);
});
test("an untracked branch never chooses a random remote", () => {
	const {pull, push} = transferTargets({...state, upstream:"",pushRemote:"",
		remotes:[state.remotes[1], {name:"backup",url:"three"}]});
	assert.equal(pull, undefined);
	assert.equal(push, undefined);
});
