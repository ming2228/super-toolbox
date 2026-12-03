import assert from "node:assert/strict";
import {test} from "node:test";
import {closeRequestTab, openRequestTab, parseRequestTabs} from "./requestTabs.ts";

test("restores ordered, unique request, case and replay keys", () => {
	assert.deepEqual(parseRequestTabs(JSON.stringify({
		keys: ["request:a", "case:b", "request:a", "folder:d", "historyItem:c", null, "request:"],
		activeKey: "case:b"
	})), {keys: ["request:a", "case:b", "historyItem:c"], activeKey: "case:b"});
});

test("ignores invalid storage and an active key absent from the saved tabs", () => {
	assert.deepEqual(parseRequestTabs("{"), {keys: [], activeKey: null});
	assert.deepEqual(parseRequestTabs('{"keys":["request:a"],"activeKey":"request:b"}'), {
		keys: ["request:a"], activeKey: null
	});
});

test("opening an existing tab keeps its position", () => {
	const keys = ["request:a", "case:b"];
	assert.equal(openRequestTab(keys, "request:a"), keys);
	assert.deepEqual(openRequestTab(keys, "request:c"), [...keys, "request:c"]);
});

test("closing the active tab prefers its right neighbor, then its left", () => {
	const keys = ["request:a", "case:b", "historyItem:c"];
	assert.equal(closeRequestTab(keys, "case:b", "case:b").activeKey, "historyItem:c");
	assert.equal(closeRequestTab(keys, "historyItem:c", "historyItem:c").activeKey, "case:b");
	assert.equal(closeRequestTab(["case:b"], "case:b", "case:b").activeKey, null);
	assert.deepEqual(closeRequestTab(keys, "case:b", "request:a"), {
		keys: ["request:a", "historyItem:c"], activeKey: "request:a"
	});
});
