import {it} from "node:test";
import assert from "node:assert/strict";
import {conflictBlocks, chooseConflict} from "./conflictModel.ts";

it("resolves only the chosen hunk and preserves surrounding CRLF and other conflicts", () => {
	const text = "before\r\n<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> main\r\nafter\r\n<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> main\r\n";
	assert.equal(conflictBlocks(text).length, 2);
	const chosen = chooseConflict(text, 0, "both");
	assert.equal(chosen, "before\r\nours\r\ntheirs\r\nafter\r\n<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> main\r\n");
	assert.equal(chooseConflict(chosen, 0, "theirs"), "before\r\nours\r\ntheirs\r\nafter\r\ny\r\n");
});

it("handles diff3 base sections and custom conflict marker sizes", () => {
	const text = "<<<<<<<<<< HEAD\nours\n|||||||||| base\nbase\n==========\ntheirs\n>>>>>>>>>> feature\n";
	assert.equal(conflictBlocks(text)[0].ours, "ours\n");
	assert.equal(chooseConflict(text, 0, "ours"), "ours\n");
});

it("uses configured marker sizes smaller than seven", () => {
	const text = "<<<<< HEAD\nours\n=====\ntheirs\n>>>>> feature\n";
	assert.equal(conflictBlocks(text, 5).length, 1);
	assert.equal(chooseConflict(text, 0, "ours", 5), "ours\n");
});
