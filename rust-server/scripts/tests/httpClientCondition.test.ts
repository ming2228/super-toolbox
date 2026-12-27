import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {HttpConditionExpr} from "../core/utils/httpClientTypes.js";
import {conditionFromIf, isConditionGroup, normalizeConditionExpr} from "../core/utils/httpClientCondition.js";
import {evalConditionExpr, type OpsRuntime} from "../core/utils/httpClientOps.js";

function runtime(over: Partial<OpsRuntime> = {}): OpsRuntime {
	return {
		vars: {},
		url: "http://127.0.0.1/shop/items",
		headers: {"X-App": "demo"},
		method: "GET",
		collectionId: "c",
		environmentId: null,
		envKeys: new Set(),
		collectionKeys: new Set(),
		tempKeys: new Set(),
		logs: [],
		tests: [],
		...over
	};
}

describe("normalizeConditionExpr", () => {
	it("wraps a legacy leaf as an AND group", () => {
		const next = normalizeConditionExpr({source: "var", key: "flag", op: "eq", value: "1"});
		assert.deepEqual(next, {
			join: "and",
			items: [{source: "var", key: "flag", op: "eq", value: "1"}]
		});
	});

	it("keeps groups and maps nested leaves", () => {
		const next = normalizeConditionExpr({
			join: "or",
			items: [
				{source: "var", key: "a", op: "eq", value: "1"},
				{join: "and", items: [{source: "var", key: "b", op: "eq", value: "2"}]}
			]
		});
		assert.equal(isConditionGroup(next), true);
		assert.equal(isConditionGroup(next) && next.join, "or");
		assert.equal(isConditionGroup(next) && next.items.length, 2);
	});

	it("upgrades a legacy if op into cond", () => {
		const cond = conditionFromIf({
			type: "if",
			then: "skipRest",
			source: "status",
			op: "eq",
			value: "200"
		});
		assert.deepEqual(cond, {
			join: "and",
			items: [{source: "status", op: "eq", value: "200"}]
		});
	});
});

describe("evalConditionExpr", () => {
	it("empty AND is true and empty OR is false", () => {
		const rt = runtime();
		assert.equal(evalConditionExpr({join: "and", items: []}, rt), true);
		assert.equal(evalConditionExpr({join: "or", items: []}, rt), false);
	});

	it("ANDs leaves and ORs nested groups", () => {
		const rt = runtime({vars: {a: "1", b: "2", c: "3"}});
		const expr: HttpConditionExpr = {
			join: "and",
			items: [
				{source: "var", key: "a", op: "eq", value: "1"},
				{
					join: "or",
					items: [
						{source: "var", key: "b", op: "eq", value: "no"},
						{source: "var", key: "c", op: "eq", value: "3"}
					]
				}
			]
		};
		assert.equal(evalConditionExpr(expr, rt), true);
		assert.equal(
			evalConditionExpr(
				{
					join: "and",
					items: [
						{source: "var", key: "a", op: "eq", value: "1"},
						{source: "var", key: "b", op: "eq", value: "no"}
					]
				},
				rt
			),
			false
		);
	});

	it("evaluates a legacy leaf when without wrapping in the caller", () => {
		const rt = runtime({vars: {flag: "yes"}});
		assert.equal(evalConditionExpr({source: "var", key: "flag", op: "eq", value: "yes"}, rt), true);
		assert.equal(evalConditionExpr({source: "var", key: "flag", op: "eq", value: "no"}, rt), false);
	});
});

describe("precision comparisons", () => {
	it("compares JSONPath without collapsing neighboring numbers", () => {
		const response = {status: 200, headers: {}, durationMs: 1, body: '{"id":9007199254740993,"amount":0.12345678901234567892}'};
		const match = (key: string, op: "gt" | "lt" | "eq", value: string) =>
			evalConditionExpr({source: "jsonpath", key, op, value}, runtime(), response);
		assert.equal(match("$.id", "eq", "9007199254740993"), true);
		assert.equal(match("$.id", "gt", "9007199254740992"), true);
		assert.equal(match("$.amount", "gt", "0.12345678901234567891"), true);
		assert.equal(match("$.amount", "lt", "0.12345678901234567893"), true);
		assert.equal(match("$.amount", "lt", "abc"), false);
	});
});
