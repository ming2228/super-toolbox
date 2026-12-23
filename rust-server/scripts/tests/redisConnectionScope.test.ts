import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {getBaseRedisConnectionId} from "../core/utils/redisConnectionScope.js";

describe("getBaseRedisConnectionId", () => {
	it("removes the DB scope suffix before looking up the saved connection", () => {
		assert.equal(getBaseRedisConnectionId("connection-1::db:3"), "connection-1");
	});

	it("keeps an unscoped connection ID unchanged", () => {
		assert.equal(getBaseRedisConnectionId("connection-1"), "connection-1");
	});
});
