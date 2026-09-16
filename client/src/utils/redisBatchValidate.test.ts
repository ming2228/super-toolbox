import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {validateRedisBatchRequest} from "./redisBatchValidate.ts";

const target = {connectionId: "c1", db: 0};

describe("validateRedisBatchRequest", () => {
	it("rejects empty deletes and writes", () => {
		assert.throws(
			() => validateRedisBatchRequest({targets: [target], deletes: [], writes: []}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && e.message.includes("不能同时为空")
		);
	});
	it("rejects delete+write same key", () => {
		assert.throws(
			() => validateRedisBatchRequest({
				targets: [target],
				deletes: ["a"],
				writes: [{key: "a", type: "string", value: "1"}]
			}),
			(e: Error & {statusCode?: number}) => e.message.includes("不能同时删除并写入")
		);
	});
	it("rejects empty hash", () => {
		assert.throws(
			() => validateRedisBatchRequest({
				targets: [target],
				deletes: [],
				writes: [{key: "h", type: "hash", value: {}}]
			}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && e.message.includes("Hash")
		);
	});
});
