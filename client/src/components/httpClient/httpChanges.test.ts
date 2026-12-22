import assert from "node:assert/strict";
import {describe, it} from "node:test";
import type {HttpChange} from "../../http/httpClient.ts";
import {buildChanges, canAddHttpChild, matchesField, overrideValue, sharedPatch} from "./httpChanges.ts";

describe("HTTP collaboration", () => {
	it("permits creation for owned nodes and shared editors, but never a path-only grant", () => {
		assert.equal(canAddHttpChild(undefined), false);
		assert.equal(canAddHttpChild({}), true);
		assert.equal(canAddHttpChild({shared: true}), false);
		assert.equal(canAddHttpChild({shared: true, editor: true}), true);
		assert.equal(canAddHttpChild({shared: true, editor: true, pathOnly: true}), false);
	});

	it("finds parameters by resource, localized label and key without searching values", () => {
		const field = {path: ["文件夹", "登录"], field: "headers", parameter: "X-TEST", value: "personal-value"};
		assert.equal(matchesField(field, "登录 请求头 X-test"), true);
		assert.equal(matchesField(field, " HEADERS 文件夹 "), true);
		assert.equal(matchesField(field, "personal-value"), false);
	});

	it("preserves explicit empty and whitespace values while validating structured overrides", () => {
		for (const field of ["auth", "variables", "headers", "query", "path", "formItems"]) {
			assert.equal(overrideValue(field, ""), "");
			assert.equal(overrideValue(field, "123"), "123");
		}
		assert.equal(overrideValue("bodyText", "  "), "  ");
		assert.deepEqual(overrideValue("preOps", "[]"), []);
		assert.throws(() => overrideValue("postOps", "{}"));
		assert.equal(overrideValue("timeoutMs", "5000"), 5000);
		assert.throws(() => overrideValue("timeoutMs", "-1"));
	});

	it("does not overwrite unchanged masked fields when saving the shared editor", () => {
		const base = {auth: {}, headers: [{key: "Token", value: ""}], bodyText: "old"};
		assert.deepEqual(sharedPatch({...base, bodyText: ""}, JSON.stringify(base)), {bodyText: ""});
	});

	const changes: HttpChange[] = [
		{id: "c", key: "c", path: ["A"], pathIds: ["c"], field: "create"},
		{id: "f", parentId: "c", key: "f", path: ["A", "B"], pathIds: ["c", "f"], field: "create"},
		{id: "r", parentId: "f", key: "r", path: ["A", "B", "登录"], pathIds: ["c", "f", "r"], field: "create"},
		{id: "r", parentId: "f", key: "headers", path: ["A", "B", "登录"], pathIds: ["c", "f", "r"], field: "headers"},
		{id: "s", parentId: "f", key: "url", path: ["A", "B", "登录"], pathIds: ["c", "f", "s"], field: "url"},
		{id: "e", parentId: "r", key: "e", path: ["A", "B", "登录", "示例"], pathIds: ["c", "f", "r", "e"], field: "create"}
	];

	it("keeps same-name requests separate and selects only fields and necessary new ancestors", () => {
		const {roots, selection} = buildChanges(changes);
		const folder = roots[0].children?.find(node => node.title === "B");
		assert.equal(folder?.children?.filter(node => node.title === "登录").length, 2);
		assert.deepEqual(selection(["field:e", "field:r", roots[0].key]).sort(), ["c", "e", "f", "r"]);
		assert.deepEqual(selection(["field:headers"]).sort(), ["c", "f", "headers", "r"]);
		assert.deepEqual(selection(["field:e"], false), ["e"]);
		assert.deepEqual(selection([]), []);
	});

	it("leaves unrelated fields and existing ancestors untouched", () => {
		const {selection} = buildChanges(changes.filter(item => item.field !== "create"));
		assert.deepEqual(selection(["field:headers"]), ["headers"]);
	});
});
