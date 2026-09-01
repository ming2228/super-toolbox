import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {applyVarHint, filterVarNames, findOpenTemplate, mergeVarNames} from "./varHint.ts";

describe("findOpenTemplate", () => {
	it("matches {{ and {{tok at end or middle", () => {
		assert.deepEqual(findOpenTemplate("{{", 2), {from: 0, prefix: ""});
		assert.deepEqual(findOpenTemplate("{{tok", 5), {from: 0, prefix: "tok"});
		assert.deepEqual(findOpenTemplate("pre {{tok post", 9), {from: 4, prefix: "tok"});
		assert.deepEqual(findOpenTemplate("{{a}} {{b", 9), {from: 6, prefix: "b"});
	});

	it("ignores closed templates and cursor outside", () => {
		assert.equal(findOpenTemplate("{{token}}", 9), null);
		assert.equal(findOpenTemplate("hello", 5), null);
		assert.equal(findOpenTemplate("{{a}} rest", 10), null);
	});

	it("ignores caret inside or on braces of a closed {{token}}", () => {
		assert.equal(findOpenTemplate("{{token}}", 4), null);
		assert.equal(findOpenTemplate("{{token}}", 0), null);
		assert.equal(findOpenTemplate("{{token}}", 9), null);
	});
});

describe("applyVarHint", () => {
	it("inserts name and closing braces", () => {
		assert.deepEqual(applyVarHint("{{tok", 5, "token"), {text: "{{token}}", cursor: 9});
		assert.deepEqual(applyVarHint("x{{", 3, "id"), {text: "x{{id}}", cursor: 7});
	});

	it("does not duplicate }}", () => {
		assert.deepEqual(applyVarHint("{{tok}}", 5, "token"), {text: "{{token}}", cursor: 9});
	});

	it("does not rewrite a closed template when caret is inside the name", () => {
		assert.equal(applyVarHint("{{token}}", 4, "timeout"), null);
	});

	it("returns null when there is no open template", () => {
		assert.equal(applyVarHint("hello", 5, "x"), null);
	});
});

describe("filterVarNames and mergeVarNames", () => {
	it("filters by prefix and merges unique sorted keys", () => {
		assert.deepEqual(filterVarNames(["token", "timeout", "id"], "t"), ["token", "timeout"]);
		assert.deepEqual(mergeVarNames(["b", "", "a"], ["a", "c"]), ["a", "b", "c"]);
	});
});
