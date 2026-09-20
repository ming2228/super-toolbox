import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {coerceVarScope, varScopeSelectOptions} from "./varScopes.ts";

describe("varScopes", () => {
	it("hides 集合 when collection scope is not allowed", () => {
		assert.deepEqual(
			varScopeSelectOptions(false).map((o) => o.value),
			["temp", "env"]
		);
		assert.equal(
			varScopeSelectOptions(true).some((o) => o.value === "collection"),
			true
		);
	});

	it("coerces leftover collection to temp when not allowed", () => {
		assert.equal(coerceVarScope("collection", false), "temp");
		assert.equal(coerceVarScope("collection", true), "collection");
		assert.equal(coerceVarScope("env", false), "env");
	});
});
