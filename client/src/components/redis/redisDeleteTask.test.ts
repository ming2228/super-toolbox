import {test} from "node:test";
import assert from "node:assert/strict";
import {runDeleteTask} from "./redisDeleteTask.ts";
import type {DeleteTaskProgress, DeleteTaskRequest} from "../../http/redis.ts";

const selection = {
	folders:[{path:["user"],selected:true}, {path:["user","auth"],selected:false}],
	keys:[{key:"user:keep",selected:false}]
};
const start = {taskId:"id", deleted:0, scanned:0, skipped:0, stopped:false, done:false};
const batch = {...start, deleted:100, scanned:101};
const stopped = {...batch, stopped:true, done:true};

test("submits scoped rules once and keeps cumulative server progress until done", async () => {
	const requests: DeleteTaskRequest[] = [];
	const updates: DeleteTaskProgress[] = [];
	const finished = {...batch, scanned:103, skipped:2, done:true};
	const replies = [start, batch, finished];
	const result = await runDeleteTask(selection, "user:*", async body => {
		requests.push(body);
		return replies.shift()!;
	}, () => false, data => updates.push(data));
	assert.deepEqual(requests, [{action:"start", filterPattern:"user:*", ...selection},
		{action:"step", taskId:"id"}, {action:"step", taskId:"id"}]);
	assert.deepEqual(updates, [start, batch, finished]);
	assert.deepEqual(result, finished);
});

test("stop waits for an in-flight batch without requesting another one", async () => {
	let stop = false;
	const calls: string[] = [];
	const result = await runDeleteTask(selection, "", async body => {
		calls.push(body.action);
		if (body.action === "start") return start;
		if (body.action === "stop") return stopped;
		stop = true;
		return batch;
	}, () => stop, () => {});
	assert.deepEqual(calls, ["start","step","stop"]);
	assert.deepEqual(result, stopped);
});

test("a scope change during startup stops immediately after start", async () => {
	const calls: string[] = [];
	await runDeleteTask(selection, "", async body => {
		calls.push(body.action);
		return body.action === "start" ? start : stopped;
	}, () => true, () => {});
	assert.deepEqual(calls, ["start","stop"]);
});

test("lost step replies trigger cleanup, never replay deletion", async () => {
	const calls: string[] = [];
	const updates: DeleteTaskProgress[] = [];
	await assert.rejects(runDeleteTask(selection, "", async body => {
		calls.push(body.action);
		if (body.action === "step") throw new Error("lost");
		return body.action === "start" ? start : stopped;
	}, () => false, data => updates.push(data)), /lost/);
	assert.deepEqual(calls, ["start","step","stop"]);
	assert.deepEqual(updates, [start, stopped]);
});

test("a server error keeps the last counts and stops without retry", async () => {
	const calls: string[] = [];
	const failed = {...stopped, error:"read only"};
	const result = await runDeleteTask(selection, "", async body => {
		calls.push(body.action);
		return body.action === "start" ? start : failed;
	}, () => false, () => {});
	assert.deepEqual(calls, ["start","step"]);
	assert.deepEqual(result, failed);
});
