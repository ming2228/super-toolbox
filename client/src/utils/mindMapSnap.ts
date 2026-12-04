import {mindMapTopicSize, type layoutMindMap} from "../../../shared/mindMap.ts";

const SNAP_DISTANCE_PX = 8;

type PositionedTopic = ReturnType<typeof layoutMindMap>[number];
type Point = PositionedTopic["position"];
export type MindMapGuide = {x: number; top: number; bottom: number};

export function snapMindMapPosition(
	layout: PositionedTopic[], id: string, position: Point, zoom: number
): {position: Point; guide?: MindMapGuide} {
	const moving = layout.find((topic) => topic.id === id);
	if (!moving?.parentId) return {position};

	const {width} = mindMapTopicSize(false);
	const tolerance = SNAP_DISTANCE_PX / zoom;
	const sides = moving.direction === "left" ? [-1, 1] : [1, -1];
	const movingBranch = new Set([id]);
	let best: {target: PositionedTopic; x: number; dx: number; dy: number} | undefined;

	// The layout visits parents before their descendants.
	for (const target of layout) {
		if (target.parentId !== null && movingBranch.has(target.parentId)) movingBranch.add(target.id);
		if (movingBranch.has(target.id)) continue;

		const targetSize = mindMapTopicSize(target.parentId === null);
		const dy = Math.abs(target.position.y - position.y);
		for (const side of sides) {
			const x = target.position.x + side * targetSize.width / 2;
			const dx = x - (position.x + side * width / 2);
			const distance = Math.abs(dx);
			if (distance > tolerance) continue;
			if (best && (distance > Math.abs(best.dx) || (distance === Math.abs(best.dx) && dy >= best.dy))) continue;
			best = {target, x, dx, dy};
		}
	}

	if (!best) return {position};
	return {
		position: {x: position.x + best.dx, y: position.y},
		guide: {
			x: best.x,
			top: Math.min(position.y - moving.height / 2, best.target.position.y - best.target.height / 2),
			bottom: Math.max(position.y + moving.height / 2, best.target.position.y + best.target.height / 2)
		}
	};
}
