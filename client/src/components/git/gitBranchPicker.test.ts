import {test} from "node:test";
import assert from "node:assert/strict";
import {deletionTarget, remoteGroups, trackedLocal} from "./gitBranchPicker.ts";

const topic = {remote:"origin", branch:"feature/ui", hash:"abc"};
const fork = {...topic, remote:"fork"};
const main = {...topic, branch:"main"};

test("search matches remote names and nested branches across groups", () => {
	const branches = [topic, fork, main];
	assert.deepEqual([...remoteGroups(branches, " UI ")], [["origin", [topic]], ["fork", [fork]]]);
	assert.deepEqual([...remoteGroups(branches, "origin/")], [["origin", [topic, main]]]);
	assert.equal(remoteGroups(branches, "missing").size, 0);
});

test("tracking requires an exact upstream and prefers the current branch, then the same name", () => {
	const tracking = [{local:"custom", upstream:"origin/feature/ui"}];
	assert.equal(trackedLocal(fork, tracking, "custom"), undefined);
	assert.equal(trackedLocal(topic, tracking, null), "custom");
	tracking.push({local:"feature/ui", upstream:"origin/feature/ui"});
	assert.equal(trackedLocal(topic, tracking, "main"), "feature/ui");
	assert.equal(trackedLocal(topic, tracking, "custom"), "custom");
});

test("deleting a local branch only offers the matching upstream and destination", () => {
	const data = {repoId:"test", tracking:[{local:"custom", upstream:"fork/feature/ui"}],
		remotes:[{name:"origin",url:"first"}, {name:"fork",url:"second"}], branches:[topic, fork]};
	assert.deepEqual(deletionTarget(data, "custom"), {...fork, url:"second"});
	assert.equal(deletionTarget(data, topic.branch), undefined);
	assert.equal(deletionTarget({...data, branches:[topic]}, "custom"), undefined);
	assert.equal(deletionTarget({...data, remotes:[]}, "custom"), undefined);
});
