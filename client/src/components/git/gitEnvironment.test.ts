import assert from "node:assert/strict";
import {test} from "node:test";
import http from "../../http/defaultInstance.ts";
import {gitEnvApi, type GitTool} from "../../http/gitEnvironment.ts";
import {gitCapabilities, unsupportedActions} from "./gitCapabilities.ts";
import {gitDownloadSources} from "./GitEnvironmentManager.tsx";

function tool(...capabilities: string[]): GitTool {
	return {id: "git", path: "/bin/git", version: "2.0.0", source: "system", issue: null, capabilities};
}

test("missing basic support blocks repository actions, even on a partially detected candidate", () => {
	for (const candidate of [undefined, tool("absolute", "commit", "restore", "switch", "merge", "mergeBase")]) {
		assert.ok(Object.values(gitCapabilities(candidate)).every(value => !value));
		assert.equal(unsupportedActions(candidate), "仓库操作");
	}
});

test("partial Git support keeps unrelated actions available", () => {
	const candidate = tool("basic", "absolute", "switch", "commit", "merge");
	assert.deepEqual(gitCapabilities(candidate), {
		basic: true, commit: true, switch: true, merge: true, restore: false,
		cherryPick: false, stashWrite: true, stashApply: false,
	});
	assert.equal(unsupportedActions(candidate), "放弃修改、Cherry-pick、恢复 Stash");
	assert.equal(unsupportedActions(tool(...candidate.capabilities, "restore", "mergeBase")), "");
});

test("absolute path lookup guards commit hooks and Stash writes independently of merge-base", () => {
	const caps = gitCapabilities(tool("basic", "restore", "commit", "mergeBase"));
	assert.equal(caps.commit, false);
	assert.equal(caps.stashWrite, false);
	assert.equal(caps.stashApply, false);
	assert.equal(caps.cherryPick, true);
	assert.equal(caps.restore, true);
});

test("Git keeps server source order and offers the legacy source only for a missing list", () => {
	const sources = [
		{id: "huawei", label: "华为云 · MinGit"},
		{id: "github", label: "GitHub Desktop · dugite-native"},
		{id: "gh-proxy-org", label: "gh-proxy.org"},
	];
	assert.deepEqual(gitDownloadSources(sources), sources);
	assert.deepEqual(gitDownloadSources([]), []);
	assert.deepEqual(gitDownloadSources(undefined), [sources[1]]);
});

test("Git versions and installation forward the chosen source without falling back on failure", async t => {
	const bodies: unknown[] = [];
	t.mock.method(http, "post", async (path: string, body: {action: string}, options?: {timeout: number}) => {
		assert.equal(path, "/projectRunner/gitEnvironment");
		if (body.action === "download") assert.ok(options && options.timeout > 60000);
		bodies.push(body);
		return {success: false, message: "服务端忙"};
	});
	await gitEnvApi.versions("gh-proxy-org");
	await gitEnvApi.run({action: "select", id: ""});
	const result = await gitEnvApi.run({action: "download", source: "gh-proxy-org", version: "2.47.2"});
	assert.equal(result.message, "服务端忙");
	await gitEnvApi.versions();
	await gitEnvApi.run({action: "download", version: "2.47.2"});
	assert.deepEqual(bodies, [
		{action: "versions", source: "gh-proxy-org"}, {action: "select", id: ""},
		{action: "download", source: "gh-proxy-org", version: "2.47.2"},
		{action: "versions"}, {action: "download", version: "2.47.2"},
	]);
});
