type Point = {x: number; y: number};
type Size = {width: number; height: number};
type Box = Size & {position: Point};
type Axis = "x" | "y";
const gap = 14;

function freeOnAxis(position: Point, size: Size, occupied: Box[], axis: Axis): Point {
	const cross = axis === "x" ? "y" : "x";
	const sizeKey = axis === "x" ? "width" : "height";
	const crossSize = axis === "x" ? "height" : "width";
	const intervals: [number, number][] = [];
	for (const box of occupied) {
		if (Math.abs(position[cross] - box.position[cross]) >= (size[crossSize] + box[crossSize]) / 2 + gap) continue;
		const radius = (size[sizeKey] + box[sizeKey]) / 2 + gap;
		intervals.push([box.position[axis] - radius, box.position[axis] + radius]);
	}
	const origin = position[axis];
	if (!intervals.some(([min, max]) => min < origin && origin < max)) return position;

	// Merge forbidden intervals so a correction cannot land inside the next node.
	intervals.sort(([left], [right]) => left - right);
	let [start, end] = intervals[0]!;
	for (const [min, max] of intervals.slice(1)) {
		if (min < end) {
			end = Math.max(end, max);
			continue;
		}
		if (start < origin && origin < end) break;
		start = min;
		end = max;
	}
	const closest = origin - start <= end - origin ? start : end;
	return {...position, [axis]: closest};
}

export function openDiagramPosition(position: Point, size: Size, occupied: Box[], verticalOnly = false): Point {
	const vertical = freeOnAxis(position, size, occupied, "y");
	if (verticalOnly || vertical === position) return vertical;
	const horizontal = freeOnAxis(position, size, occupied, "x");
	return Math.abs(horizontal.x - position.x) < Math.abs(vertical.y - position.y) ? horizontal : vertical;
}

export function separateDiagramNodes<T extends {id: string; position: Point}>(
	nodes: T[], sizeOf: (node: T) => Size, verticalOnly = false
): T[] {
	const occupied: Box[] = [];
	let moved = false;
	const separated = nodes.map((node) => {
		const size = sizeOf(node);
		const position = openDiagramPosition(node.position, size, occupied, verticalOnly);
		occupied.push({...size, position});
		if (position === node.position) return node;
		moved = true;
		return {...node, position};
	});
	return moved ? separated : nodes;
}
