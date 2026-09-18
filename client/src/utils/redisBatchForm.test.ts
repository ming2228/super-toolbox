import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {
	countMismatchesForTarget,
	mapMismatchesToForceItems,
	mergeRedisBatchDeletes,
	commitRedisBatchDeleteDraft,
	emptyRedisBatchWriteDrafts,
	addHashFieldDraft,
	addListItemDraft,
	addSetMemberDraft,
	addZSetMemberDraft,
	omitBlankRedisBatchWriteCards,
	assembleRedisBatchWrites,
	type RedisBatchWriteCardInput,
	type RedisBatchWriteDrafts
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

function card(
	partial: Partial<RedisBatchWriteCardInput> & {drafts?: Partial<RedisBatchWriteDrafts>}
): RedisBatchWriteCardInput {
	return {
		id: partial.id ?? 1,
		key: partial.key ?? "",
		type: partial.type ?? "string",
		drafts: {...emptyRedisBatchWriteDrafts(), ...partial.drafts},
		...(partial.ttl !== undefined ? {ttl: partial.ttl} : {})
	};
}

describe("omitBlankRedisBatchWriteCards", () => {
	it("drops cards with empty key, empty current draft, and no ttl", () => {
		assert.deepEqual(
			omitBlankRedisBatchWriteCards([
				card({key: "", type: "string", drafts: {string: ""}}),
				card({key: "  ", type: "hash", drafts: {hash: []}}),
				card({key: "k", type: "string", drafts: {string: ""}}),
				card({key: "", type: "string", drafts: {string: ""}, ttl: 10})
			]),
			[
				card({key: "k", type: "string", drafts: {string: ""}}),
				card({key: "", type: "string", drafts: {string: ""}, ttl: 10})
			]
		);
	});
	it("ignores other-type cache when deciding blank", () => {
		assert.deepEqual(
			omitBlankRedisBatchWriteCards([
				card({
					type: "string",
					drafts: {string: "", hash: [{id: 1, field: "a", value: "1"}]}
				})
			]),
			[]
		);
	});
});

describe("assembleRedisBatchWrites", () => {
	it("keeps string values as text including empty string when key is set", () => {
		const res = assembleRedisBatchWrites([
			card({key: "k", type: "string", drafts: {string: "hello"}}),
			card({key: "e", type: "string", drafts: {string: ""}})
		]);
		assert.equal(res.ok, true);
		if (res.ok) {
			assert.equal(res.writes[0].value, "hello");
			assert.equal(res.writes[1].value, "");
		}
	});
	it("builds hash object, list/set arrays, and zset pairs", () => {
		const res = assembleRedisBatchWrites([
			card({
				key: "h",
				type: "hash",
				drafts: {hash: [{id: 1, field: "a", value: "1"}]}
			}),
			card({
				id: 2,
				key: "l",
				type: "list",
				drafts: {list: [{id: 1, value: "x"}]}
			}),
			card({id: 3, key: "s", type: "set", drafts: {set: ["m"]}}),
			card({
				id: 4,
				key: "z",
				type: "zset",
				drafts: {zset: [{id: 1, member: "m", score: 1.5}]}
			})
		]);
		assert.equal(res.ok, true);
		if (res.ok) {
			assert.deepEqual(res.writes[0].value, {a: "1"});
			assert.deepEqual(res.writes[1].value, ["x"]);
			assert.deepEqual(res.writes[2].value, ["m"]);
			assert.deepEqual(res.writes[3].value, [{member: "m", score: 1.5}]);
		}
	});
	it("submits only the current type after switching", () => {
		const res = assembleRedisBatchWrites([
			card({
				key: "k",
				type: "string",
				drafts: {string: "v", hash: [{id: 1, field: "a", value: "1"}]}
			})
		]);
		assert.equal(res.ok, true);
		if (res.ok) assert.equal(res.writes[0].value, "v");
	});
	it("omits leftover blank cards", () => {
		const res = assembleRedisBatchWrites([
			card({key: "", type: "hash"}),
			card({key: "k", type: "string", drafts: {string: "v"}})
		]);
		assert.equal(res.ok, true);
		if (res.ok) {
			assert.equal(res.writes.length, 1);
			assert.equal(res.writes[0].key, "k");
		}
	});
	it("fails empty hash with key prefix", () => {
		const res = assembleRedisBatchWrites([card({key: "h1", type: "hash"})]);
		assert.deepEqual(res, {ok: false, message: "h1：Hash 不能为空"});
	});
	it("fails duplicate hash fields with key prefix", () => {
		const res = assembleRedisBatchWrites([
			card({
				key: "h1",
				type: "hash",
				drafts: {
					hash: [
						{id: 1, field: "a", value: "1"},
						{id: 2, field: "a", value: "2"}
					]
				}
			})
		]);
		assert.deepEqual(res, {ok: false, message: "h1：Hash field 重复"});
	});
	it("fails empty list/set/zset with key prefix", () => {
		assert.deepEqual(assembleRedisBatchWrites([card({key: "l1", type: "list"})]), {
			ok: false,
			message: "l1：List/Set 不能为空"
		});
		assert.deepEqual(assembleRedisBatchWrites([card({key: "s1", type: "set"})]), {
			ok: false,
			message: "s1：List/Set 不能为空"
		});
		assert.deepEqual(assembleRedisBatchWrites([card({key: "z1", type: "zset"})]), {
			ok: false,
			message: "z1：ZSet 不能为空"
		});
	});
	it("includes ttl when set", () => {
		const res = assembleRedisBatchWrites([
			card({key: "k", type: "string", drafts: {string: "v"}, ttl: 30})
		]);
		assert.equal(res.ok, true);
		if (res.ok) assert.equal(res.writes[0].ttl, 30);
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

describe("addHashFieldDraft", () => {
	it("trims field and appends", () => {
		const res = addHashFieldDraft([], "  a  ", "1", 1);
		assert.deepEqual(res, {ok: true, next: [{id: 1, field: "a", value: "1"}]});
	});
	it("rejects blank field", () => {
		const res = addHashFieldDraft([], "  ", "1", 1);
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.message, "field 不能为空");
	});
	it("rejects duplicate field", () => {
		const res = addHashFieldDraft([{id: 1, field: "a", value: "1"}], "a", "2", 2);
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.message, "field 已存在");
	});
});

describe("addListItemDraft", () => {
	it("appends including duplicates", () => {
		const first = addListItemDraft([], "x", 1);
		assert.equal(first.ok, true);
		if (!first.ok) return;
		const second = addListItemDraft(first.next, "x", 2);
		assert.deepEqual(second, {
			ok: true,
			next: [
				{id: 1, value: "x"},
				{id: 2, value: "x"}
			]
		});
	});
	it("rejects empty string without message", () => {
		const res = addListItemDraft([], "", 1);
		assert.deepEqual(res, {ok: false});
	});
});

describe("addSetMemberDraft", () => {
	it("rejects empty string without message", () => {
		assert.deepEqual(addSetMemberDraft([], ""), {ok: false});
	});
	it("rejects duplicate member", () => {
		const res = addSetMemberDraft(["a"], "a");
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.message, "成员已存在");
	});
});

describe("addZSetMemberDraft", () => {
	it("rejects empty member without message", () => {
		assert.deepEqual(addZSetMemberDraft([], "", 1, 1), {ok: false});
	});
	it("rejects non-finite score", () => {
		const res = addZSetMemberDraft([], "m", Number.NaN, 1);
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.message, "score 无效");
	});
	it("rejects duplicate member", () => {
		const res = addZSetMemberDraft([{id: 1, member: "m", score: 1}], "m", 2, 2);
		assert.equal(res.ok, false);
		if (!res.ok) assert.equal(res.message, "member 已存在");
	});
});
