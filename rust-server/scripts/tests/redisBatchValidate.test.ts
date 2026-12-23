import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	BATCH_MAX_DELETES,
	BATCH_MAX_TARGETS,
	BATCH_MAX_WRITES,
	classifyWriteByType,
	validateRedisBatchRequest
} from "../core/utils/redisBatch.js";

const target = {connectionId: "c1", db: 0};

describe("validateRedisBatchRequest", () => {
	it("accepts one delete", () => {
		assert.doesNotThrow(() =>
			validateRedisBatchRequest({targets: [target], deletes: ["k"], writes: []})
		);
	});
	it("rejects empty deletes and writes", () => {
		assert.throws(
			() => validateRedisBatchRequest({targets: [target], deletes: [], writes: []}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400 && e.message.includes("不能同时为空")
		);
	});
	it("rejects too many targets", () => {
		assert.throws(
			() => validateRedisBatchRequest({
				targets: Array.from({length: BATCH_MAX_TARGETS + 1}, (_, i) => ({connectionId: `c${i}`, db: 0})),
				deletes: ["k"],
				writes: []
			}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});
	it("rejects too many deletes or writes", () => {
		assert.throws(
			() => validateRedisBatchRequest({
				targets: [target],
				deletes: Array.from({length: BATCH_MAX_DELETES + 1}, (_, i) => `k${i}`),
				writes: []
			}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
		assert.throws(
			() => validateRedisBatchRequest({
				targets: [target],
				deletes: [],
				writes: Array.from({length: BATCH_MAX_WRITES + 1}, (_, i) => ({
					key: `k${i}`,
					type: "string" as const,
					value: "v"
				}))
			}),
			(e: Error & {statusCode?: number}) => e.statusCode === 400
		);
	});
	it("rejects duplicate write keys and delete+write same key", () => {
		assert.throws(
			() => validateRedisBatchRequest({
				targets: [target],
				deletes: [],
				writes: [
					{key: "a", type: "string", value: "1"},
					{key: "a", type: "string", value: "2"}
				]
			}),
			(e: Error & {statusCode?: number}) => e.message.includes("重复")
		);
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

describe("classifyWriteByType", () => {
	it("classifies none/same/other", () => {
		assert.equal(classifyWriteByType("string", "none"), "create");
		assert.equal(classifyWriteByType("string", "string"), "overwrite");
		assert.equal(classifyWriteByType("string", "hash"), "mismatch");
	});
});
