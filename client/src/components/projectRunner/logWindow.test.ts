import {it} from "node:test";
import assert from "node:assert/strict";
import {mergeLogPage, pageBounds, type LogPage} from "./logWindow.ts";

function page(start: number, count: number, latest: number): LogPage {
	return {
		generation: "a", latest, hasOlder: start > 1, hasNewer: start + count <= latest,
		lines: Array.from({length: count}, (_, i) => ({seq: start + i, stream: "out", text: "message"})),
	};
}

it("pages in both directions beyond the 3000 line window", () => {
	let window = page(5001, 1000, 6000);
	for (let i = 4001; i >= 1; i -= 1000) {
		assert.deepEqual(pageBounds(window, "older"), {before: i + 1000});
		window = mergeLogPage(window, page(i, 1000, 6000), "older");
	}
	assert.equal(window.lines.length, 3000);
	assert(!window.hasOlder && window.hasNewer);
	assert.deepEqual(pageBounds(window, "newer"), {after: 3000});
	window = mergeLogPage(window, page(3001, 1000, 6000), "newer");
	assert.equal(window.lines[0].seq, 1001);
	assert.equal(window.lines.length, 3000);
	assert(window.hasOlder && window.hasNewer);
});

it("never mixes different launches", () => {
	const old = page(20, 5, 24);
	const fresh = {...page(1, 1, 1), generation: "b"};
	assert.deepEqual(mergeLogPage(old, fresh, "newer"), fresh);
});

it("advances across sparse and empty search results", () => {
	const first = {...page(7, 1, 1000), hasNewer: false};
	assert.deepEqual(pageBounds(first, "newer"), {after: 1000});
	const next = mergeLogPage(first, page(1010, 0, 1009), "newer");
	assert.deepEqual(pageBounds(next, "newer"), {after: 1009});
	assert.equal(next.lines, first.lines);
});
