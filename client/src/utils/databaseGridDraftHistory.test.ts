import assert from "node:assert/strict";
import {test} from "node:test";
import {createGridDraftHistory, moveGridDraftHistory, stageGridDrafts} from "./databaseGridDraftHistory.ts";

test("undoes and redoes whole paste steps with the prior draft values", () => {
	const first = {editId: "row1", column: 0};
	const second = {editId: "row2", column: 0};
	let history = createGridDraftHistory();
	history = stageGridDrafts(history, [{...first, value: null}], false);
	history = stageGridDrafts(history, [{...first, value: "one"}, {...second, value: "two"}], true);
	history = stageGridDrafts(history, [{...second, value: "new two"}], true);
	history = moveGridDraftHistory(history, false);
	assert.equal(history.drafts.get("row2")?.get(0), "two");
	history = moveGridDraftHistory(history, false);
	assert.equal(history.drafts.get("row1")?.get(0), null);
	assert.equal(history.drafts.has("row2"), false);
	history = moveGridDraftHistory(history, true);
	assert.equal(history.drafts.get("row1")?.get(0), "one");
	assert.equal(history.drafts.get("row2")?.get(0), "two");
	history = moveGridDraftHistory(history, true);
	assert.equal(history.drafts.get("row2")?.get(0), "new two");
});

test("a new paste replaces the redo path and an unchanged paste creates no step", () => {
	const target = {editId: "row1", column: 0};
	let history = createGridDraftHistory();
	history = stageGridDrafts(history, [{...target, value: "first"}], true);
	assert.equal(stageGridDrafts(history, [{...target, value: "first"}], true), history);
	history = stageGridDrafts(history, [{...target, value: "second"}], true);
	history = moveGridDraftHistory(history, false);
	assert.equal(history.drafts.get("row1")?.get(0), "first");
	assert.equal(stageGridDrafts(history, [{...target, value: "first"}], true), history);
	history = moveGridDraftHistory(history, false);
	assert.equal(stageGridDrafts(history, [{...target, value: undefined}], true), history);
	history = stageGridDrafts(history, [{...target, value: "new"}], true);
	assert.equal(moveGridDraftHistory(history, true), history);
	assert.equal(moveGridDraftHistory(history, false).drafts.size, 0);
});

test("preserves a later direct edit when undoing and redoing a paste", () => {
	const first = {editId: "row1", column: 0};
	const second = {editId: "row1", column: 1};
	let history = createGridDraftHistory();
	history = stageGridDrafts(history, [{...first, value: "first"}, {...second, value: "second"}], true);
	history = stageGridDrafts(history, [{...first, value: "direct edit"}], false);
	history = moveGridDraftHistory(history, false);
	assert.deepEqual([...history.drafts.get("row1")!], [[0, "direct edit"]]);
	history = moveGridDraftHistory(history, true);
	assert.deepEqual([...history.drafts.get("row1")!], [[0, "direct edit"], [1, "second"]]);
	history = moveGridDraftHistory(history, false);
	history = stageGridDrafts(history, [{...second, value: null}], false);
	assert.equal(moveGridDraftHistory(history, true), history);
});
