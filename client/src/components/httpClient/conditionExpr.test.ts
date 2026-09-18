import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {asConditionGroup, ifOpCondition, isConditionGroup} from "./conditionExpr.ts";

describe("conditionExpr", () => {
	it("wraps a leaf as an AND group", () => {
		const group = asConditionGroup({source: "var", key: "a", op: "eq", value: "1"}, "pre");
		assert.equal(isConditionGroup(group), true);
		assert.equal(group.join, "and");
		assert.equal(group.items.length, 1);
	});

	it("reads cond from a new if op and source from a legacy if op", () => {
		const fromCond = ifOpCondition(
			{cond: {join: "or", items: [{source: "url", op: "contains", value: "/a"}]}},
			"pre"
		);
		assert.equal(isConditionGroup(fromCond) && fromCond.join, "or");
		const fromLegacy = ifOpCondition({source: "status", op: "eq", value: "200"}, "post");
		assert.deepEqual(fromLegacy, {
			join: "and",
			items: [{source: "status", op: "eq", value: "200"}]
		});
	});
});
