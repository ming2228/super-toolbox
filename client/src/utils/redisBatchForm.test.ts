import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	countMismatchesForTarget,
	mapMismatchesToForceItems,
	mergeRedisBatchDeletes,
	omitBlankRedisBatchWriteRows,
	parseRedisBatchWriteRows,
	commitRedisBatchDeleteDraft
} from "./redisBatchForm.ts";

describe("mergeRedisBatchDeletes", () => {
	it("merges and dedupes preserving order", () => {
		assert.deepEqual(mergeRedisBatchDeletes(["a", "b"], ["b", "c"]), ["a", "b", "c"]);
	});
});

describe("commitRedisBatchDeleteDraft", () => {
	it("includes a typed-but-unconfirmed key so execute does not treat deletes as empty", () => {
		assert.deepEqual(commitRedisBatchDeleteDraft([], "common_blessing_list_new"), [
			"common_blessing_list_new"
		]);
	});

	it("trims draft and ignores empty draft", () => {
		assert.deepEqual(commitRedisBatchDeleteDraft(["a"], "  b  "), ["a", "b"]);
		assert.deepEqual(commitRedisBatchDeleteDraft(["a"], "   "), ["a"]);
	});
});

describe("parseRedisBatchWriteRows", () => {
	it("keeps string values as text", () => {
		const res = parseRedisBatchWriteRows([{key: "k", type: "string", value: "hello"}]);
		assert.equal(res.ok, true);
		if (res.ok) assert.equal(res.writes[0].value, "hello");
	});
	it("parses json types", () => {
		const res = parseRedisBatchWriteRows([{key: "h", type: "hash", value: '{"a":"1"}'}]);
		assert.equal(res.ok, true);
		if (res.ok) assert.deepEqual(res.writes[0].value, {a: "1"});
	});
	it("fails illegal json", () => {
		const res = parseRedisBatchWriteRows([{key: "h", type: "hash", value: "{"}]);
		assert.equal(res.ok, false);
	});
	it("omits blank rows before parse so leftover 增行 does not fail JSON", () => {
		const res = parseRedisBatchWriteRows([
			{key: "", type: "hash", value: ""},
			{key: "k", type: "string", value: "v"}
		]);
		assert.equal(res.ok, true);
		if (res.ok) {
			assert.equal(res.writes.length, 1);
			assert.equal(res.writes[0].key, "k");
		}
	});
	it("all-blank rows parse as empty writes", () => {
		const res = parseRedisBatchWriteRows([{key: "", type: "string", value: ""}]);
		assert.equal(res.ok, true);
		if (res.ok) assert.deepEqual(res.writes, []);
	});
	it("still parses remaining non-blank rows and fails illegal json", () => {
		const res = parseRedisBatchWriteRows([
			{key: "", type: "string", value: ""},
			{key: "h", type: "hash", value: "{"}
		]);
		assert.equal(res.ok, false);
	});
});

describe("omitBlankRedisBatchWriteRows", () => {
	it("drops rows with empty key, empty value, and no ttl", () => {
		assert.deepEqual(
			omitBlankRedisBatchWriteRows([
				{key: "", type: "string", value: ""},
				{key: "  ", type: "hash", value: "  "},
				{key: "k", type: "string", value: ""},
				{key: "", type: "string", value: "", ttl: 10}
			]),
			[
				{key: "k", type: "string", value: ""},
				{key: "", type: "string", value: "", ttl: 10}
			]
		);
	});
});

describe("countMismatchesForTarget", () => {
	it("counts mismatches for that connectionId+db only", () => {
		const mismatches = [
			{connectionId: "c1", db: 0, key: "a", expectedType: "string" as const, actualType: "hash"},
			{connectionId: "c1", db: 0, key: "b", expectedType: "string" as const, actualType: "list"},
			{connectionId: "c1", db: 1, key: "c", expectedType: "string" as const, actualType: "set"},
			{connectionId: "c2", db: 0, key: "d", expectedType: "string" as const, actualType: "zset"}
		];
		assert.equal(countMismatchesForTarget(mismatches, "c1", 0), 2);
		assert.equal(countMismatchesForTarget(mismatches, "c1", 1), 1);
		assert.equal(countMismatchesForTarget(mismatches, "c2", 1), 0);
	});
});

describe("mapMismatchesToForceItems", () => {
	it("uses mismatch connectionId+db and write by key", () => {
		const writes = [{key: "k", type: "string" as const, value: "v"}];
		const items = mapMismatchesToForceItems(
			[
				{connectionId: "c1", db: 0, key: "k", expectedType: "string", actualType: "hash"},
				{connectionId: "c2", db: 1, key: "k", expectedType: "string", actualType: "list"}
			],
			writes
		);
		assert.equal(items.length, 2);
		assert.equal(items[0].connectionId, "c1");
		assert.equal(items[0].db, 0);
		assert.equal(items[1].connectionId, "c2");
		assert.equal(items[1].db, 1);
		assert.equal(items[0].write, writes[0]);
		assert.equal(items[1].write, writes[0]);
	});
});
