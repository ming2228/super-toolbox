import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	applyPathParams,
	displayUrl,
	pathPlaceholderKeys,
	serializeQuery,
	splitUrlQuery,
	syncPathItems
} from "../src/utils/httpClientUrlParams.ts";

describe("httpClientUrlParams", () => {
	it("splits query out of displayed url and keeps template host", () => {
		const {pathUrl, query} = splitUrlQuery("{{baseUrl}}/oa/{id}?x=1&y=2");
		assert.equal(pathUrl, "{{baseUrl}}/oa/{id}");
		assert.deepEqual(
			query.map((q) => [q.key, q.value, q.enabled]),
			[
				["x", "1", true],
				["y", "2", true]
			]
		);
	});

	it("does not treat {{var}} as a path placeholder", () => {
		assert.deepEqual(pathPlaceholderKeys("{{baseUrl}}/oa/{id}/{{token}}"), ["id"]);
	});

	it("syncPathItems keeps values for existing keys", () => {
		const next = syncPathItems("{{baseUrl}}/a/{id}/b/{name}", [
			{key: "id", value: "9", enabled: true},
			{key: "gone", value: "x", enabled: true}
		]);
		assert.deepEqual(
			next.map((p) => [p.key, p.value]),
			[
				["id", "9"],
				["name", ""]
			]
		);
	});

	it("syncPathItems keeps remarks by key", () => {
		const next = syncPathItems("/a/{id}/b/{name}", [
			{key: "id", value: "9", enabled: true, remark: "订单号"}
		]);
		assert.equal(next[0].remark, "订单号");
		assert.equal(next[1].remark, undefined);
	});

	it("serializeQuery ignores remark", () => {
		assert.equal(
			serializeQuery([{key: "a", value: "1", enabled: true, remark: "note"}]),
			"a=1"
		);
	});

	it("serializeQuery skips disabled and empty keys", () => {
		assert.equal(
			serializeQuery([
				{key: "a", value: "1", enabled: true},
				{key: "b", value: "2", enabled: false},
				{key: "", value: "z", enabled: true}
			]),
			"a=1"
		);
	});

	it("displayUrl omits question mark when query empty", () => {
		assert.equal(displayUrl("/oa/{id}", []), "/oa/{id}");
		assert.equal(displayUrl("/oa/{id}", [{key: "x", value: "1", enabled: true}]), "/oa/{id}?x=1");
	});

	it("applyPathParams replaces placeholders", () => {
		assert.equal(
			applyPathParams("{{baseUrl}}/oa/{id}", [{key: "id", value: "12", enabled: true}]),
			"{{baseUrl}}/oa/12"
		);
	});

	it("applyPathParams rejects missing or blank path values", () => {
		assert.throws(
			() => applyPathParams("/oa/{id}", [{key: "id", value: "", enabled: true}]),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && e.message === "路径参数 id 未填写"
		);
		assert.throws(
			() => applyPathParams("/oa/{id}", [{key: "id", value: "   ", enabled: true}]),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && e.message === "路径参数 id 未填写"
		);
		assert.throws(
			() => applyPathParams("/oa/{id}", []),
			(e: Error & {statusCode?: number}) =>
				e.statusCode === 400 && e.message === "路径参数 id 未填写"
		);
	});
});
