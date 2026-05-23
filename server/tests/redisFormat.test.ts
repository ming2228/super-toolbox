import {describe, it} from "node:test";
import assert from "node:assert/strict";

// 与 client 逻辑保持一致，便于单测
function tryParseJson(text: string): {ok: true; data: unknown} | {ok: false; error: string} {
	try {
		return {ok: true, data: JSON.parse(text)};
	} catch (e) {
		return {ok: false, error: (e as Error).message};
	}
}

function canUseJsonPretty(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed) return false;
	const parsed = tryParseJson(trimmed);
	if (!parsed.ok) return false;
	return parsed.data !== null && typeof parsed.data === "object";
}

describe("canUseJsonPretty", () => {
	it("accepts object and array", () => {
		assert.equal(canUseJsonPretty('{"a":1}'), true);
		assert.equal(canUseJsonPretty("[1,2]"), true);
	});

	it("rejects number string and quoted string primitives", () => {
		assert.equal(canUseJsonPretty("123"), false);
		assert.equal(canUseJsonPretty('"hello"'), false);
		assert.equal(canUseJsonPretty("true"), false);
		assert.equal(canUseJsonPretty("null"), false);
	});

	it("rejects invalid json", () => {
		assert.equal(canUseJsonPretty("{bad}"), false);
		assert.equal(canUseJsonPretty("plain text"), false);
	});
});
