import {it} from "node:test";
import assert from "node:assert/strict";
import {createMergeModel, chooseSide, editResult, markResolved, unresolvedCount, resolution} from "./threeWayMerge.ts";

const working = "prefix\n<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> feature\nsuffix\n";
function model() {
	return createMergeModel({working, markerSize: 7, ours: {text: "prefix\nleft\nsuffix\n", mode: "100644", size: 19}, theirs: {text: "prefix\nright\nsuffix\n", mode: "100644", size: 20}, base: {text: "prefix\nbase\nsuffix\n", mode: "100644", size: 19}, baseMerge: working.replace("=======", "||||||| base\nbase\n======="), path: "a", version: "v"});
}

it("starts with clean base content and tracks independent side decisions", () => {
	let m = model();
	assert.equal(m.content, "prefix\nbase\nsuffix\n");
	assert.equal(unresolvedCount(m), 1);
	m = chooseSide(m, 0, "ours", "accept");
	assert.equal(m.content, "prefix\nleft\nsuffix\n");
	assert.equal(unresolvedCount(m), 1);
	m = chooseSide(m, 0, "theirs", "discard");
	assert.equal(unresolvedCount(m), 0);
	assert.equal(resolution(m).content, "prefix\nleft\nsuffix\n");
});

it("can include both sides or discard both back to base", () => {
	let m = chooseSide(model(), 0, "theirs", "accept");
	m = chooseSide(m, 0, "ours", "accept");
	assert.equal(m.content, "prefix\nleft\nright\nsuffix\n");
	m = chooseSide(m, 0, "ours", "discard");
	m = chooseSide(m, 0, "theirs", "discard");
	assert.equal(m.content, "prefix\nbase\nsuffix\n");
});

it("preserves free edits outside a conflict and updates its anchors", () => {
	let m = editResult(model(), 0, 0, "manual header\n");
	m = chooseSide(m, 0, "ours", "accept");
	assert.equal(m.content, "manual header\nprefix\nleft\nsuffix\n");
	m = editResult(m, m.regions[0].from, m.regions[0].to, "custom\n");
	m = markResolved(m, 0);
	assert.equal(unresolvedCount(m), 0);
	assert.equal(m.content, "manual header\nprefix\ncustom\nsuffix\n");
});

it("handles empty-side deletion and preserves CRLF when serializing", () => {
	const snapshot = {working: "modified\r\n", markerSize: 7, baseMerge: null, ours: {text: "modified\r\n", mode: "100644", size: 10}, theirs: null, base: {text: "base\r\n", mode: "100644", size: 6}, path: "a", version: "v"};
	let m = createMergeModel(snapshot);
	m = chooseSide(m, 0, "ours", "discard");
	m = chooseSide(m, 0, "theirs", "accept");
	assert.equal(resolution(m).choice, "theirs");
	const edited = markResolved(editResult(createMergeModel(snapshot), 0, 5, "custom\n"), 0);
	assert.equal(resolution(edited).content, "custom\r\n");
});

it("saves newly typed result text after previously selecting a deletion", () => {
	let m = createMergeModel({working: "modified\n", markerSize: 7, ours: {text: "modified\n", mode: "100644", size: 9}, theirs: null, base: {text: "base\n", mode: "100644", size: 5}, path: "a", version: "v"});
	m = chooseSide(chooseSide(m, 0, "ours", "discard"), 0, "theirs", "accept");
	m = editResult(m, 0, 0, "replacement\n");
	assert.deepEqual(resolution(m), {choice: "manual", content: "replacement\n"});
});

it("maps source highlights correctly when the other side added non-conflicting lines", () => {
	const m = createMergeModel({working: "incoming header\n" + working, markerSize: 7, baseMerge: working.replace("=======", "||||||| base\nbase\n======="), ours: {text: "prefix\nleft\nsuffix\n", mode: "100644", size: 19}, theirs: {text: "incoming header\nprefix\nright\nsuffix\n", mode: "100644", size: 36}, base: {text: "prefix\nbase\nsuffix\n", mode: "100644", size: 19}, path: "a", version: "v"});
	assert.equal(m.regions[0].oursFrom, 7);
	assert.equal(m.regions[0].theirsFrom, 23);
	assert.equal(m.content, "incoming header\nprefix\nbase\nsuffix\n");
});

it("keeps adjacent result regions separate when accepting either conflict", () => {
	const base = model();
	const first = base.regions[0];
	let m = {...base, content: "base\nbase\n", regions: [{...first, id: 0, from: 0, to: 5}, {...first, id: 1, from: 5, to: 10}]};
	m = chooseSide(m, 0, "ours", "accept");
	assert.equal(m.regions[1].from, 5);
	m = chooseSide(m, 1, "theirs", "accept");
	assert.equal(m.content, "left\nright\n");
	assert.equal(m.regions[0].to, 5);
});

it("requires explicit manual confirmation if both sides are discarded without a matching base", () => {
	let m = model();
	m.regions[0].baseKnown = false;
	m = chooseSide(chooseSide(m, 0, "ours", "discard"), 0, "theirs", "discard");
	assert.equal(unresolvedCount(m), 1);
	assert.equal(unresolvedCount(markResolved(m, 0)), 0);
});

it("keeps repeated conflicts associated with their own base when Git trims shared prefixes", () => {
	const gap = Array.from({length: 10}, (_, i) => `unchanged ${i}\n`).join("");
	const block = (prefix: string, base?: string) => `<<<<<<< HEAD\n${prefix}left\n${base !== undefined ? `||||||| base\n${base}` : ""}=======\n${prefix}right\n>>>>>>> feature\n`;
	let m = createMergeModel({working: "common\n" + block("") + gap + block(""), baseMerge: block("common\n", "BASE ONE\n") + gap + block("", "BASE TWO\n"), markerSize: 7, ours: {text: "common\nleft\n" + gap + "left\n", mode: "100644", size: 0}, theirs: {text: "common\nright\n" + gap + "right\n", mode: "100644", size: 0}, base: {text: "BASE ONE\n" + gap + "BASE TWO\n", mode: "100644", size: 0}, path: "a", version: "v"});
	assert.equal(m.regions[0].base, "BASE ONE\n");
	assert.equal(m.regions[1].base, "BASE TWO\n");
	m = chooseSide(chooseSide(m, 0, "ours", "discard"), 0, "theirs", "discard");
	assert.equal(m.content, "common\nBASE ONE\n" + gap + "BASE TWO\n");
});
