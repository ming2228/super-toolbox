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

test("keeps stacks and neighboring branches apart when node contents have different heights", () => {
	let topics = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "branch", {side: "right"});
	topics = addMindMapTopic(topics, MIND_MAP_ROOT, "neighbor", {side: "right"});
	topics = addMindMapTopic(topics, "branch", "first");
	topics = addMindMapTopic(topics, "branch", "second");
	topics = addMindMapTopic(topics, "neighbor", "other");
	const heights = new Map([["branch", 280], ["first", 120], ["second", 70], ["neighbor", 96], ["other", 100]]);
	const positioned = new Map(layoutMindMap(topics, undefined, heights).map((node) => [node.id, node]));
	const above = (upper: string, lower: string) => {
		const a = positioned.get(upper)!;
		const b = positioned.get(lower)!;
		assert.ok(a.position.y + a.height / 2 < b.position.y - b.height / 2);
	};
	above("branch", "neighbor");
	above("first", "second");
	above("second", "other");
	assert.equal(positioned.get("branch")!.height, 280);
});

test("preserves multiline text and optional comments when restoring topics", () => {
	const old = [{...newMindMap()[0], label: "第一行\n第二行", comment: " 评论一\n评论二 "}];
	const [root] = parseMindMap(JSON.stringify(old));
	assert.equal(root!.label, "第一行\n第二行");
	assert.deepEqual(root!.comments, [{id: "legacy", text: "评论一\n评论二"}]);
	const comments = [...root!.comments!, {id: "new", text: "新增评论"}];
	assert.deepEqual(parseMindMap(JSON.stringify([{...old[0], comments}]))[0]!.comments, comments);
	assert.equal(parseMindMap(JSON.stringify(newMindMap()))[0]!.comments, undefined);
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
