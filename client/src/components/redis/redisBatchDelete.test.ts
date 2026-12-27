import {test} from "node:test";
import assert from "node:assert/strict";
import {parseDeleteLines, runBatchDelete, type BatchDeleteRow} from "./redisBatchDelete.ts";

const targets = Array.from({length: 7}, (_, i): BatchDeleteRow => ({
	scope: "conn::db:" + i, label: "DB " + i, status: "等待"
}));
const rules = {keys:[{key:"demo", selected:true}], prefixes:["user:"], folders:[]};
const initial = {deleted:0, scanned:0, skipped:0, stopped:false, done:false};

test("batch inputs preserve spaces and literal metacharacters, ignoring blank and duplicate lines", () => {
	assert.deepEqual(parseDeleteLines(" a* \r\n a* \n \nfoo?\nbar:\n"), [" a* ", "foo?", "bar:"]);
});

test("three workers isolate DB failures and drain the remaining queue", async () => {
	let peak = 0;
	let active = 0;
	const rows = await runBatchDelete(targets, rules, "d*", async (scope, body) => {
		if (body.action === "start") {
			assert.deepEqual(body, {action:"start", ...rules, filterPattern:"d*"});
			peak = Math.max(peak, ++active);
			return {...initial, taskId:scope};
		}
		assert.equal(body.taskId, scope);
		active--;
		return {...initial, taskId:scope, done:true, deleted:1, error:scope === targets[1].scope ? "failed" : undefined};
	}, () => false, () => {});
	assert.equal(peak, 3);
	assert.equal(rows[1].status, "失败");
	assert.equal(rows.filter(row => row.status === "已完成").length, 6);
	assert.equal(rows[1].progress?.deleted, 1);
});

test("stop cancels queued scopes and lets each active task clean up", async () => {
	let stop = false;
	const calls: string[] = [];
	const rows = await runBatchDelete(targets, rules, "", async (scope, body) => {
		calls.push(body.action);
		if (body.action === "step") stop = true;
		return {...initial, taskId:scope, done:body.action === "stop", stopped:body.action === "stop"};
	}, () => stop, () => {});
	assert.equal(calls.filter(action => action === "start").length, 3);
	assert.equal(calls.filter(action => action === "stop").length, 3);
	assert.deepEqual(rows.map(row => row.status), ["已停止","已停止","已停止","未执行","未执行","未执行","未执行"]);
});
