import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {formatActualRequest} from "./formatActualRequest.ts";

describe("formatActualRequest", () => {
	it("renders method, url, headers and body like a raw HTTP request", () => {
		const text = formatActualRequest({
			method: "POST",
			url: "http://127.0.0.1/p?id=abc",
			headers: {"content-type": "application/json", "x-debug": "abc"},
			body: '["abc"]'
		});
		assert.equal(
			text,
			[
				"POST http://127.0.0.1/p?id=abc",
				"content-type: application/json",
				"x-debug: abc",
				"",
				'["abc"]'
			].join("\n")
		);
	});

	it("omits body section when body is empty", () => {
		const text = formatActualRequest({
			method: "GET",
			url: "http://127.0.0.1/",
			headers: {accept: "*/*"},
			body: ""
		});
		assert.equal(text, "GET http://127.0.0.1/\naccept: */*");
	});
});
