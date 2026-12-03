export const MIND_MAP_ROOT = "root";
export const MIND_MAP_MAX_NODES = 400;
export const MIND_MAP_LABEL_LIMIT = 120;
export const MIND_MAP_STORAGE_KEY = "node-tools:mind-map:v1";
export const MIND_MAP_NAME_LIMIT = 80;

type Point = {x: number; y: number};
export type MindMapSide = "left" | "right";

export type AddMindMapTopicOptions = {afterId?: string; side?: MindMapSide};

export type MindMapTopic = {
	id: string;
	parentId: string | null;
	label: string;
	side?: MindMapSide;
	collapsed?: boolean;
	offset?: Point;
};

export type MindMapSummary = {id: string; name: string; revision: number; updatedAt: number};
export type MindMapDocument = MindMapSummary & {topics: MindMapTopic[]};

type PositionedTopic = MindMapTopic & {
	position: Point;
	direction: MindMapSide;
	branch: number;
	hasChildren: boolean;
};

const HORIZONTAL_GAP = 238;
const VERTICAL_GAP = 78;

export function newMindMap(): MindMapTopic[] {
	return [{id: MIND_MAP_ROOT, parentId: null, label: "中心主题"}];
}

function byParent(topics: MindMapTopic[]): Map<string, MindMapTopic[]> {
	const children = new Map<string, MindMapTopic[]>();
	for (const topic of topics) {
		if (topic.parentId === null) continue;
		const list = children.get(topic.parentId);
		if (list) list.push(topic);
		else children.set(topic.parentId, [topic]);
	}
	return children;
}

function isStoredTopic(value: unknown): value is MindMapTopic {
	if (!value || typeof value !== "object") return false;
	return "id" in value && typeof value.id === "string" && value.id.length > 0 &&
		"label" in value && typeof value.label === "string" &&
		"parentId" in value && (typeof value.parentId === "string" || value.parentId === null);
}

export function parseMindMap(raw: string | null): MindMapTopic[] {
	try {
		const parsed: unknown = JSON.parse(raw ?? "null");
		if (!Array.isArray(parsed)) return newMindMap();
		const byId = new Map<string, MindMapTopic>();
		for (const topic of parsed.slice(0, MIND_MAP_MAX_NODES)) {
			if (!isStoredTopic(topic) || byId.has(topic.id)) continue;
			const offset = topic.offset;
			byId.set(topic.id, {
				id: topic.id,
				parentId: topic.parentId,
				label: topic.label.trim().slice(0, MIND_MAP_LABEL_LIMIT) || "新主题",
				side: topic.side === "left" || topic.side === "right" ? topic.side : undefined,
				collapsed: topic.id !== MIND_MAP_ROOT && topic.collapsed === true,
				offset: offset && Number.isFinite(offset.x) && Number.isFinite(offset.y)
					? {x: offset.x, y: offset.y} : undefined
			});
		}
		const root = byId.get(MIND_MAP_ROOT);
		if (!root || root.parentId !== null) return newMindMap();
		const children = byParent([...byId.values()]);
		const ordered = [root];
		for (let i = 0; i < ordered.length; i += 1) {
			for (const child of children.get(ordered[i]!.id) ?? []) ordered.push(child);
		}
		return ordered;
	} catch {
		return newMindMap();
	}
}

export function addMindMapTopic(
	topics: MindMapTopic[], parentId: string, id: string, {afterId, side: rootSide}: AddMindMapTopicOptions = {}
): MindMapTopic[] {
	if (topics.length >= MIND_MAP_MAX_NODES || !topics.some((topic) => topic.id === parentId)) return topics;
	const parentTopics = topics.map((topic) => topic.id === parentId && topic.collapsed ? {...topic, collapsed: false} : topic);
	const index = topics.findIndex((topic) => topic.id === afterId && topic.parentId === parentId);
	let side: MindMapSide | undefined;
	if (parentId === MIND_MAP_ROOT) {
		const branches = topics.filter((topic) => topic.parentId === MIND_MAP_ROOT);
		const left = branches.filter((branch) => branch.side === "left").length;
		side = index >= 0 ? topics[index]?.side ?? "right" : rootSide ?? (left < branches.length - left ? "left" : "right");
	}
	const next = {id, parentId, label: "新主题", side};
	if (index < 0) return [...parentTopics, next];
	return [...parentTopics.slice(0, index + 1), next, ...parentTopics.slice(index + 1)];
}

export function removeMindMapBranch(topics: MindMapTopic[], id: string): MindMapTopic[] {
	if (id === MIND_MAP_ROOT || !topics.some((topic) => topic.id === id)) return topics;
	const children = byParent(topics);
	const pending = [id];
	const removed = new Set<string>();
	while (pending.length) {
		const current = pending.pop()!;
		removed.add(current);
		for (const child of children.get(current) ?? []) pending.push(child.id);
	}
	return topics.filter((topic) => !removed.has(topic.id));
}

export function layoutMindMap(topics: MindMapTopic[], drag?: {id: string; position: Point}): PositionedTopic[] {
	const descendants = byParent(topics);
	const measured = new Map<string, number>();
	const visible: PositionedTopic[] = [];
	const root = topics.find((topic) => topic.id === MIND_MAP_ROOT)!;
	const roots = descendants.get(root.id) ?? [];
	const rootPosition = drag?.id === root.id ? drag.position : root.offset ?? {x: 0, y: 0};
	visible.push({...root, position: rootPosition, direction: "right", branch: -1, hasChildren: roots.length > 0});

	const measure = (topic: MindMapTopic): number => {
		const value = topic.collapsed ? 1 : Math.max(1, (descendants.get(topic.id) ?? []).reduce((sum, child) => sum + measure(child), 0));
		measured.set(topic.id, value);
		return value;
	};

	const place = (topic: MindMapTopic, base: Point, direction: MindMapSide, branch: number) => {
		const children = descendants.get(topic.id) ?? [];
		const offset = topic.offset ?? {x: 0, y: 0};
		const position = drag?.id === topic.id ? drag.position : {x: base.x + offset.x, y: base.y + offset.y};
		visible.push({...topic, position, direction, branch, hasChildren: children.length > 0});
		if (topic.collapsed || !children.length) return;
		const x = position.x + HORIZONTAL_GAP * (direction === "right" ? 1 : -1);
		let start = position.y - ((measured.get(topic.id)! - 1) * VERTICAL_GAP) / 2;
		for (const child of children) {
			const height = measured.get(child.id)!;
			place(child, {x, y: start + ((height - 1) * VERTICAL_GAP) / 2}, direction, branch);
			start += height * VERTICAL_GAP;
		}
	};

	for (const side of ["left", "right"] as const) {
		const topics = roots.filter((topic) => (topic.side ?? "right") === side);
		const rows = topics.reduce((sum, topic) => sum + measure(topic), 0);
		let start = rootPosition.y - ((rows - 1) * VERTICAL_GAP) / 2;
		for (const topic of topics) {
			const height = measured.get(topic.id)!;
			const x = rootPosition.x + HORIZONTAL_GAP * (side === "right" ? 1 : -1);
			place(topic, {x, y: start + ((height - 1) * VERTICAL_GAP) / 2}, side, roots.indexOf(topic));
			start += height * VERTICAL_GAP;
		}
	}
	return visible;
}
