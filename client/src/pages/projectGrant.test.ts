import {it} from "node:test";
import assert from "node:assert/strict";
import {forceLabel, toggleProject} from "./projectGrant.ts";

it("never grants full access by enabling project running", () => {
	assert.equal(toggleProject(true), "query");
	assert.equal(toggleProject(false), null);
	assert.equal(toggleProject(true), "query");
});
it("distinguishes stopping and restarting for both modes", () => {
	assert.equal(forceLabel(), "强制停止");
	assert.equal(forceLabel(true), "强制停止并重启");
});
