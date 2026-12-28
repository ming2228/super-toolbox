import assert from "node:assert/strict";
import {test} from "node:test";
import {matchedConfirmations, reviewQuery} from "./databaseQueryRisk.ts";
import type {DatabaseQueryRisk} from "../http/databaseManager.ts";

const low: DatabaseQueryRisk = {statement: 1, sql: "DELETE FROM t WHERE id = 1", action: "DELETE", reason: "按条件删除", level: "low", count: 0};
const medium: DatabaseQueryRisk = {...low, level: "medium", count: 11};
const high: DatabaseQueryRisk = {...low, level: "high", count: 1001, confirmation: "DELETE"};
const check = (...risks: DatabaseQueryRisk[]) => reviewQuery({ticket: risks.length ? "ticket" : "", risks, statementCount: 1});

test("普通查询、小范围写入直接执行，单条零匹配仅提示，批量保留其他语句", () => {
	assert.deepEqual(check(), {prompt: false, empty: [], skip: false});
	for (const count of [1, 10]) assert.deepEqual(check({...low, count}), check());
	assert.deepEqual(check(low), {prompt: false, empty: [1], skip: true});
	assert.deepEqual(reviewQuery({ticket: "ok", risks: [low], statementCount: 2}), {prompt: false, empty: [1], skip: false});
});

test("中风险确认，高风险必须逐项匹配，传入顺序只包含高风险", () => {
	assert.ok(check(medium).prompt);
	assert.deepEqual(matchedConfirmations([medium], []), []);
	const risks = [low, high, medium, {...high, confirmation: "t"}];
	assert.equal(matchedConfirmations(risks, []), undefined);
	assert.equal(matchedConfirmations(risks, ["", "delete", "", "t"]), undefined);
	assert.equal(matchedConfirmations(risks, ["", "DELETE", "", ""]), undefined);
	assert.deepEqual(matchedConfirmations(risks, ["", "DELETE", "", "t"]), ["DELETE", "t"]);
});

test("无效风险结果不允许执行", () => {
	assert.throws(() => check({...high, confirmation: undefined}));
	assert.throws(() => check({...low, count: 11}));
	assert.throws(() => check({...low, statement: 2}));
	assert.throws(() => reviewQuery({ticket: "", risks: [medium], statementCount: 1}));
});
