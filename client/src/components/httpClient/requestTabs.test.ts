import assert from "node:assert/strict";
import {test} from "node:test";
import {getRequestTabCloseKeys, nextRequestTabAfterClose, openRequestTab, parseRequestTabs} from "./requestTabs.ts";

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
	const closeCase = new Set(getRequestTabCloseKeys(keys, "case:b", "one"));
	assert.deepEqual([...closeCase], ["case:b"]);
	assert.equal(nextRequestTabAfterClose(keys, closeCase, "case:b"), "historyItem:c");
	assert.equal(nextRequestTabAfterClose(keys, new Set(["historyItem:c"]), "historyItem:c"), "case:b");
	assert.equal(nextRequestTabAfterClose(["case:b"], closeCase, "case:b"), null);
	assert.equal(nextRequestTabAfterClose(keys, closeCase, "request:a"), "request:a");
});

test("closing tabs to either side preserves the clicked tab and any surviving selection", () => {
	const keys = ["request:a", "case:b", "historyItem:c", "request:d"];
	const closeRight = getRequestTabCloseKeys(keys, "case:b", "right");
	const closeLeft = getRequestTabCloseKeys(keys, "case:b", "left");
	assert.deepEqual(closeRight, ["historyItem:c", "request:d"]);
	assert.deepEqual(closeLeft, ["request:a"]);
	assert.equal(nextRequestTabAfterClose(keys, new Set(closeRight), "request:d"), "case:b");
	assert.equal(nextRequestTabAfterClose(keys, new Set(closeRight), "request:a"), "request:a");
	assert.equal(nextRequestTabAfterClose(keys, new Set(closeLeft), "request:a"), "case:b");
	assert.equal(nextRequestTabAfterClose(keys, new Set(closeLeft), "historyItem:c"), "historyItem:c");
	assert.deepEqual(getRequestTabCloseKeys(keys, "request:d", "right"), []);
	assert.deepEqual(getRequestTabCloseKeys(keys, "request:a", "left"), []);
});

test("closing all tabs clears selection and commands for a missing tab do nothing", () => {
	const keys = ["request:a", "case:b", "historyItem:c"];
	const closed = getRequestTabCloseKeys(keys, "case:b", "all");
	assert.deepEqual(closed, keys);
	assert.equal(nextRequestTabAfterClose(keys, new Set(closed), "case:b"), null);
	assert.deepEqual(getRequestTabCloseKeys(keys, "request:missing", "all"), []);
});

test("closing other tabs keeps and selects the tab that opened the menu", () => {
	const keys = ["request:a", "case:b", "historyItem:c"];
	const closed = getRequestTabCloseKeys(keys, "case:b", "others");
	assert.deepEqual(closed, ["request:a", "historyItem:c"]);
	for (const active of keys) assert.equal(nextRequestTabAfterClose(keys, new Set(closed), active), "case:b");
	assert.deepEqual(getRequestTabCloseKeys(["case:b"], "case:b", "others"), []);
});
