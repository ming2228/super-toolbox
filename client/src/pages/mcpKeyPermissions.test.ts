import assert from "node:assert/strict";
import {it} from "node:test";
import {keyPermissions} from "./mcpKeyPermissions.ts";

it("limits new keys to current account permissions even after the editor opened", () => {
	assert.deepEqual(keyPermissions(["strings"], ["strings", "redis.read", "logs.read"]), ["strings"]);
	assert.deepEqual(keyPermissions([], ["strings"]), []);
});

it("preserves saved dormant permissions when editing other permissions", () => {
	assert.deepEqual(keyPermissions(["strings", "http.read"], ["strings", "redis.write"], ["http.read", "redis.read"]),
		["strings", "redis.read"]);
});
