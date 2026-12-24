import {it} from "node:test";
import assert from "node:assert/strict";
import {forceLabel} from "./projectGrant.ts";

it("distinguishes stopping and restarting for both modes", () => {
	assert.equal(forceLabel(), "强制停止");
	assert.equal(forceLabel(true), "强制停止并重启");
});
