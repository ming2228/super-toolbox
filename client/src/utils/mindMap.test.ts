import assert from "node:assert/strict";
import {test} from "node:test";
import {addMindMapTopic, layoutMindMap, MIND_MAP_ROOT, newMindMap, parseMindMap, removeMindMapBranch} from "../../../shared/mindMap.ts";

test("restores the reachable tree and ignores duplicate or orphaned topics", () => {
	const root = newMindMap()[0]!;
	const branch = {id: "a", parentId: MIND_MAP_ROOT, label: "主题", side: "left"};
	const recovered = parseMindMap(JSON.stringify([root, branch, {...branch, label: "duplicate"}, {id: "b", parentId: "missing", label: "orphan"}]));
	assert.deepEqual(recovered.map(({id, label}) => ({id, label})), [
		{id: MIND_MAP_ROOT, label: "中心主题"}, {id: "a", label: "主题"}
	]);
	assert.deepEqual(parseMindMap("invalid"), newMindMap());
});

test("lays out branches on both sides and positions descendants on the same side", () => {
	let nodes = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "a");
	nodes = addMindMapTopic(nodes, MIND_MAP_ROOT, "b");
	nodes = addMindMapTopic(nodes, "b", "child");
	const points = new Map(layoutMindMap(nodes).map((entry) => [entry.id, entry.position]));
	assert.ok(points.get("a")!.x > 0);
	assert.ok(points.get("b")!.x < 0);
	assert.ok(points.get("child")!.x < points.get("b")!.x);
	const moving = layoutMindMap(nodes, {id: "b", position: {x: -500, y: 40}});
	assert.equal(moving.find(({id}) => id === "child")?.position.y, 40);
});

test("folds descendants, then expands a parent when a child is added", () => {
	let nodes = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "a");
	nodes = addMindMapTopic(nodes, "a", "child").map((node) => node.id === "a" ? {...node, collapsed: true} : node);
	assert.equal(layoutMindMap(nodes).some(({id}) => id === "child"), false);
	nodes = addMindMapTopic(nodes, "a", "child2");
	assert.equal(layoutMindMap(nodes).some(({id}) => id === "child"), true);
	assert.deepEqual(removeMindMapBranch(nodes, "a"), newMindMap());
	assert.equal(removeMindMapBranch(nodes, MIND_MAP_ROOT), nodes);
});

test("places each root child on the chosen side regardless of the distribution", () => {
	let nodes = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "first-left", {side: "left"});
	nodes = addMindMapTopic(nodes, MIND_MAP_ROOT, "second-left", {side: "left"});
	nodes = addMindMapTopic(nodes, MIND_MAP_ROOT, "right", {side: "right"});
	const layout = layoutMindMap(parseMindMap(JSON.stringify(nodes)));
	assert.deepEqual(layout.map(({id, direction}) => ({id, direction})), [
		{id: MIND_MAP_ROOT, direction: "right"},
		{id: "first-left", direction: "left"},
		{id: "second-left", direction: "left"},
		{id: "right", direction: "right"}
	]);
});

test("inserts siblings immediately after the selected topic and preserves the branch direction", () => {
	let nodes = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "first", {side: "left"});
	nodes = addMindMapTopic(nodes, MIND_MAP_ROOT, "last", {side: "left"});
	nodes = addMindMapTopic(nodes, MIND_MAP_ROOT, "next", {afterId: "first"});
	assert.deepEqual(nodes.map(({id}) => id), [MIND_MAP_ROOT, "first", "next", "last"]);
	assert.equal(nodes.find(({id}) => id === "next")?.side, "left");
	nodes[1] = {...nodes[1]!, side: undefined};
	nodes = addMindMapTopic(nodes, MIND_MAP_ROOT, "legacy-sibling", {afterId: "first"});
	assert.equal(nodes.find(({id}) => id === "legacy-sibling")?.side, "right");
});
