import assert from "node:assert/strict";
import {it} from "node:test";
import {defaultPermissions, editablePermissions, isServerPermission, keyPermissions} from "./mcpKeyPermissions.ts";
import {MCP_PERMISSIONS, type McpPermission} from "../../../shared/mcpPermissions.ts";

const allowed = MCP_PERMISSIONS.map(({value}) => value);

it("limits new keys to current account permissions even after the editor opened", () => {
	assert.deepEqual(keyPermissions(["strings"], ["strings", "redis.read", "logs.read"]), ["strings"]);
	assert.deepEqual(keyPermissions([], ["strings"]), []);
	assert.deepEqual(keyPermissions(["strings"], ["strings", "project", "git"]), ["strings"]);
	assert.deepEqual([...editablePermissions(["strings", "project"])], ["strings", "project"]);
});

it("preserves saved dormant regular permissions when editing other permissions", () => {
	assert.deepEqual(keyPermissions(["strings", "http.read"], ["strings", "redis.write"], ["http.read", "redis.read"]),
		["strings", "redis.read"]);
});

it("does not preselect server permissions, including on server-only accounts", () => {
	assert.deepEqual(keyPermissions(allowed, defaultPermissions), ["strings", "redis.read", "logs.read", "http.read"]);
	assert.deepEqual(keyPermissions(["project", "git"], defaultPermissions), []);
});

it("keeps regular and server selections independent and accepts each server permission alone", () => {
	const regular = allowed.filter(value => !isServerPermission(value));
	const server = allowed.filter(isServerPermission);
	assert.deepEqual(server, ["project", "git"]);
	assert.deepEqual(keyPermissions(allowed, regular), regular);
	assert.deepEqual(keyPermissions(allowed, server), ["project", "git"]);
	assert.deepEqual(keyPermissions(["project"], ["project"]), ["project"]);
	assert.deepEqual(keyPermissions(["git"], ["git"]), ["git"]);
	assert.deepEqual(keyPermissions(allowed, ["strings"], server), ["strings"]);
});

it("allows removal of each saved dormant server permission without granting an unavailable one", () => {
	const saved: McpPermission[] = ["redis.read", "project", "git"];
	assert.deepEqual([...editablePermissions([], saved)], ["project", "git"]);
	assert.deepEqual(keyPermissions(["strings"], ["strings", "project", "git"], saved), ["strings", ...saved]);
	assert.deepEqual(keyPermissions([], ["project"], saved), ["redis.read", "project"]);
	assert.deepEqual(keyPermissions([], ["git"], saved), ["redis.read", "git"]);
	assert.deepEqual(keyPermissions([], [], saved), ["redis.read"]);
	assert.deepEqual(keyPermissions([], ["git", "project"], ["project"]), ["project"]);
	assert.deepEqual(keyPermissions([], ["project", "git"], ["git"]), ["git"]);
});

it("keeps a normalized server grant once when regular permissions change", () => {
	assert.deepEqual(keyPermissions(allowed, ["strings", "project", "project"], ["project"]), ["strings", "project"]);
	assert.deepEqual(keyPermissions(allowed, ["git"], ["strings", "git"]), ["git"]);
});
