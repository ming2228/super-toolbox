import assert from "node:assert/strict";
import {test} from "node:test";
import {addMindMapTopic, layoutMindMap, mindMapTopicSize, MIND_MAP_ROOT, newMindMap} from "../../../shared/mindMap.ts";
import {snapMindMapPosition} from "./mindMapSnap.ts";

test("aligns the left or right edge of a child with the corresponding edge of the wider root", () => {
	const topics = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "moving");
	const layout = layoutMindMap(topics);
	const rootHalfWidth = mindMapTopicSize(true).width / 2;
	const childHalfWidth = mindMapTopicSize(false).width / 2;
	const edgeOffset = rootHalfWidth - childHalfWidth;

	for (const side of [-1, 1]) {
		const result = snapMindMapPosition(layout, "moving", {x: side * (edgeOffset + 2), y: 60}, 1);
		assert.deepEqual(result, {
			position: {x: side * edgeOffset, y: 60},
			guide: {x: side * rootHalfWidth, top: -29, bottom: 84}
		});
	}
});

test("uses the same eight screen pixels at different zoom levels and picks the nearest target", () => {
	let topics = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "moving", {side: "right"});
	topics = addMindMapTopic(topics, MIND_MAP_ROOT, "fixed", {side: "right"});
	topics = addMindMapTopic(topics, MIND_MAP_ROOT, "other", {side: "right"})
		.map((topic) => topic.id === "other" ? {...topic, offset: {x: 12, y: 0}} : topic);
	const layout = layoutMindMap(topics);
	const targetX = layout.find(({id}) => id === "fixed")!.position.x;
	const position = {x: targetX + 5, y: 30};

	assert.deepEqual(snapMindMapPosition(layout, "moving", position, 2), {position});
	assert.equal(snapMindMapPosition(layout, "moving", {x: targetX + 4, y: 30}, 2).position.x, targetX);
	assert.equal(snapMindMapPosition(layout, "moving", position, 0.5).position.x, targetX);
});

test("ignores nodes that move with the dragged branch and leaves the root free to move", () => {
	let topics = addMindMapTopic(newMindMap(), MIND_MAP_ROOT, "moving", {side: "left"});
	topics = addMindMapTopic(topics, "moving", "child");
	topics = addMindMapTopic(topics, "child", "grandchild");
	const layout = layoutMindMap(topics);
	const grandchild = layout.find(({id}) => id === "grandchild")!;
	const position = {x: grandchild.position.x + 2, y: 50};
	assert.deepEqual(snapMindMapPosition(layout, "moving", position, 1), {position});

	const child = layout.find(({id}) => id === "moving")!;
	const rootPosition = {x: child.position.x + 7, y: 50};
	assert.deepEqual(snapMindMapPosition(layout, MIND_MAP_ROOT, rootPosition, 1), {position: rootPosition});
});
