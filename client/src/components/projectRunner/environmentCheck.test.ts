import assert from "node:assert/strict";
import {it} from "node:test";
import http from "../../http/defaultInstance.ts";
import {envApi, type EnvCheck, type EnvTool} from "../../http/runnerEnvironment.ts";
import {environmentPreview} from "./EnvironmentCheck.tsx";

const check: EnvCheck = {
	tools: [
		{id: "sdk", kind: "jdk", major: 17},
		{id: "older", kind: "jdk", major: 11},
		{id: "default", kind: "maven"},
		{id: "other", kind: "maven"},
	] as EnvTool[],
	major: 17, profile: null, mavenProfile: "other",
	jdk: "sdk", maven: "other", issue: null,
	automatic: {jdk: "sdk", maven: "default", issue: null},
};

it("previews manual and automatic choices without changing saved bindings and confirms both together", async t => {
	const calls: unknown[] = [];
	t.mock.method(http, "post", async (path: string, body: unknown) => {
		assert.equal(path, "/projectRunner/environment");
		calls.push(body);
		return {success: true};
	});
	const preview = environmentPreview(check, {jdk: "sdk", maven: ""});
	assert.equal(preview.changed, true);
	assert.equal(preview.invalid, false);
	assert.equal(preview.jdk?.id, "sdk");
	assert.equal(preview.maven?.id, "default");
	assert.equal(environmentPreview(check, {jdk: "sdk"}).changed, true);
	assert.equal(environmentPreview(check, {jdk: "", maven: "other"}).changed, false);
	assert.equal(environmentPreview(check, {}).maven?.id, "other");
	assert.equal(calls.length, 0);
	await envApi.bind(preview.bindings, preview.saved, "profile-id", "r1");
	assert.deepEqual(calls, [{
		action: "bind", scope: "profile", id: "profile-id", revision: "r1",
		bindings: {jdk: "sdk", maven: ""}, expected: {jdk: "", maven: "other"},
	}]);
});

it("rechecks draft choices against the latest inventory and the required JDK version", () => {
	assert.equal(environmentPreview(check, {jdk: "older"}).invalid, true);
	assert.equal(environmentPreview(check, {maven: "removed"}).invalid, true);
	const updated = {...check, automatic: {...check.automatic, maven: null}};
	const preview = environmentPreview(updated, {maven: ""});
	assert.equal(preview.maven, undefined);
	assert.equal(preview.invalid, false);
});
