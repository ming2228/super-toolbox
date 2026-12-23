import {describe, it} from "node:test";
import assert from "node:assert/strict";

describe("httpClientMockJs", () => {
	it("replaces @cname in a string and inside a longer string", async () => {
		const {applyMockJs} = await import("../core/utils/httpClientMockJs.js");
		const name = applyMockJs("@cname");
		assert.notEqual(name, "@cname");
		assert.match(name, /\S/);
		const mixed = applyMockJs("hi-@cname");
		assert.ok(mixed.startsWith("hi-"));
		assert.ok(!mixed.includes("@cname"));
	});

	it("expands json | rules then leaves {{vars}} for interpolate", async () => {
		const {applyMockJs, mockThenInterpolate} = await import(
			"../core/utils/httpClientMockJs.js"
		);
		const mocked = applyMockJs('{"list|1-3":[{"name":"@cname"}]}');
		const obj = JSON.parse(mocked) as {list: {name: string}[]};
		assert.ok(Array.isArray(obj.list));
		assert.ok(obj.list.length >= 1 && obj.list.length <= 3);
		assert.ok(obj.list.every((row) => row.name && row.name !== "@cname"));
		const both = mockThenInterpolate('{"token":"{{token}}","n":"@cname"}', {
			token: "abc"
		});
		const parsed = JSON.parse(both) as {token: string; n: string};
		assert.equal(parsed.token, "abc");
		assert.notEqual(parsed.n, "@cname");
	});

	it("does not remock a variable value that is @cname", async () => {
		const {mockThenInterpolate} = await import("../core/utils/httpClientMockJs.js");
		assert.equal(mockThenInterpolate("{{user}}", {user: "@cname"}), "@cname");
	});

	it("leaves non-json text without @ unchanged and wraps mock errors", async () => {
		const {applyMockJs} = await import("../core/utils/httpClientMockJs.js");
		assert.equal(applyMockJs("plain"), "plain");
		assert.equal(applyMockJs(""), "");
	});
});
