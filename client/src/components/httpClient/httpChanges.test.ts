import assert from "node:assert/strict";
import {describe, it} from "node:test";
import type {HttpChange} from "../../http/httpClient.ts";
import {buildChanges, canAddHttpChild} from "./httpChanges.ts";

describe("HTTP collaboration", () => {
	it("permits creation for owned nodes and shared editors, but never a path-only grant", () => {
		assert.equal(canAddHttpChild(undefined), false);
		assert.equal(canAddHttpChild({}), true);
		assert.equal(canAddHttpChild({shared: true}), false);
		assert.equal(canAddHttpChild({shared: true, editor: true}), true);
		assert.equal(canAddHttpChild({shared: true, editor: true, pathOnly: true}), false);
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
