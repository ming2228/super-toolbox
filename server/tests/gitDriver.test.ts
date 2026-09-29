import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {detectDriver} from "../src/utils/git/driver.ts";

describe("detectDriver", () => {
	it("uses the injected probe", async () => {
		assert.equal(await detectDriver(async () => true), "system");
		assert.equal(await detectDriver(async () => false), "isomorphic");
	});
});
