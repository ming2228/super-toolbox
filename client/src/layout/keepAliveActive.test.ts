import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {KEEP_ALIVE_ACTIVE_DEFAULT} from "./keepAliveActive.ts";

describe("keepAliveActive", () => {
	it("defaults to active so pages outside KeepAlivePane still poll", () => {
		assert.equal(KEEP_ALIVE_ACTIVE_DEFAULT, true);
	});
});
