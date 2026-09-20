import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {HttpOp} from "../../http/httpClient.ts";
import {coerceOpsCollectionScope, coerceVarScope, varScopeSelectOptions} from "./varScopes.ts";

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

	it("persists collection scope coercion through nested operation trees", () => {
		const ops: HttpOp[] = [
			{
				type: "ifBlock",
				branches: [
					{
						kind: "else",
						ops: [{type: "setVar", scope: "collection", key: "nested", value: "value"}]
					}
				]
			},
			{type: "extract", source: "body", expr: "jsonpath", path: "$.id", varKey: "id", scope: "collection"},
			{
				type: "sendRequest",
				requestId: "request-1",
				caseId: null,
				ops: [{kind: "extract", source: "custom", varKey: "child", value: "value", scope: "collection"}]
			}
		];

		assert.deepEqual(coerceOpsCollectionScope(ops, false), [
			{
				type: "ifBlock",
				branches: [
					{
						kind: "else",
						ops: [{type: "setVar", scope: "temp", key: "nested", value: "value"}]
					}
				]
			},
			{type: "extract", source: "body", expr: "jsonpath", path: "$.id", varKey: "id", scope: "temp"},
			{
				type: "sendRequest",
				requestId: "request-1",
				caseId: null,
				ops: [{kind: "extract", source: "custom", varKey: "child", value: "value", scope: "temp"}]
			}
		]);
		assert.deepEqual(coerceOpsCollectionScope(ops, true), ops);
	});
});
