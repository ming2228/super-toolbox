import assert from "node:assert/strict";
import test from "node:test";
import {hasPendingHttpSave, scheduleHttpSave, trackHttpSave} from "./workspaceSave.ts";

test("HTTP 备份等待延迟保存及并行保存结束，取消和异常不会留下阻塞", async () => {
	const cancel = scheduleHttpSave(() => assert.fail(), 1000);
	assert.equal(hasPendingHttpSave(), true);
	cancel();
	cancel();
	assert.equal(hasPendingHttpSave(), false);
	const write = Promise.withResolvers<string>();
	const started = Promise.withResolvers<void>();
	const cleanup = scheduleHttpSave(() => {
		void trackHttpSave(write.promise);
		started.resolve();
	}, 0);
	await started.promise;
	cleanup();
	await assert.rejects(trackHttpSave(Promise.reject(new Error("保存失败"))));
	assert.equal(hasPendingHttpSave(), true);
	write.resolve("ok");
	await write.promise;
	assert.equal(hasPendingHttpSave(), false);
});
