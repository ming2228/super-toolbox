import assert from "node:assert/strict";
import {test} from "node:test";
import {
	adjacentWindowStart, logAnchorOffset, logWindowAnchor, logWindowLayout,
	previewBlocksForWindow, windowLineCount, windowStartForLine,
} from "./logPreviewWindow.ts";

test("a distant line uses a bounded window and only neighboring disk blocks", () => {
	const total = 8_000_123;
	const first = windowStartForLine(7_999_999, total);
	const count = windowLineCount(first, total);
	assert.equal(first, 7_999_919);
	assert.equal(count, 160);
	assert.deepEqual(previewBlocksForWindow(first, count, total), [15999, 16000, 16001]);
	assert.equal(windowStartForLine(total, total), 7_999_964);
	assert.equal(windowLineCount(1, 0), 0);
});

test("replacing a window preserves the original wrapped line and its inset", () => {
	const before = logWindowLayout(421, 160, new Map([[490, 75], [520, 100]]));
	const anchor = logWindowAnchor(before, 2617);
	assert.deepEqual(anchor, {line: 520, within: 92});
	const after = logWindowLayout(501, 160, new Map([[520, 100]]));
	assert.equal(logAnchorOffset(after, anchor), 567);
	assert.deepEqual(logWindowAnchor(after, 567), anchor);
});

test("crossing the edge moves half a window without skipping visible lines", () => {
	const layout = logWindowLayout(1, 160, new Map());
	assert.equal(adjacentWindowStart(layout, 2900, 700, 1, 1_000_000), 81);
	const shifted = logWindowLayout(81, 160, new Map());
	assert.equal(adjacentWindowStart(shifted, 875, 700, -1, 1_000_000), 1);
	assert.equal(adjacentWindowStart(layout, 2900, 700, 1, 160), 1);
	assert.equal(adjacentWindowStart(layout, 1800, 1200, 1, 1_000_000), 73);
});
