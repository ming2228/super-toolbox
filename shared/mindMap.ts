export const MIND_MAP_ROOT = "root";
export const MIND_MAP_MAX_NODES = 400;
export const MIND_MAP_LABEL_LIMIT = 120;
export const MIND_MAP_COMMENT_LIMIT = 2000;
export const MIND_MAP_STORAGE_KEY = "super-toolbox:mind-map:v1";
export const MIND_MAP_NAME_LIMIT = 80;

type Point = {x: number; y: number};
export type MindMapSide = "left" | "right";

export type AddMindMapTopicOptions = {afterId?: string; side?: MindMapSide};
export type MindMapComment = {id: string; text: string};

export type MindMapTopic = {
	id: string;
	parentId: string | null;
	label: string;
	comments?: MindMapComment[];
	side?: MindMapSide;
	collapsed?: boolean;
	offset?: Point;
};

export type MindMapSummary = {id: string; name: string; revision: number; updatedAt: number};
export type MindMapDocument = MindMapSummary & {kind: "mind-map"; topics: MindMapTopic[]};

type PositionedTopic = MindMapTopic & {
	position: Point;
	direction: MindMapSide;
	branch: number;
	hasChildren: boolean;
	height: number;
};

const HORIZONTAL_GAP = 238;
const VERTICAL_GAP = 30;

export function mindMapTopicSize(root: boolean) {
	return root ? {width: 188, height: 58} : {width: 174, height: 48};
}

export function newMindMap(id = MIND_MAP_ROOT): MindMapTopic[] {
	return [{id, parentId: null, label: "中心主题"}];
}

export function upgradeMindMapTopic({comment, ...topic}: MindMapTopic & {comment?: unknown}): MindMapTopic {
	const previous = typeof comment === "string" ? comment.trim() : "";
	return topic.comments === undefined && previous
		? {...topic, comments: [{id: "legacy", text: previous}]}
		: topic;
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

function isStoredTopic(value: unknown): value is MindMapTopic & {comment?: unknown} {
	if (!value || typeof value !== "object") return false;
	return "id" in value && typeof value.id === "string" && value.id.length > 0 &&
		"label" in value && typeof value.label === "string" &&
		"parentId" in value && (typeof value.parentId === "string" || value.parentId === null);
}

function parseStoredComments(value: unknown): MindMapComment[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const comments = new Map<string, MindMapComment>();
	for (const item of value) {
		if (!item || typeof item.id !== "string" || !item.id || comments.has(item.id) || typeof item.text !== "string") continue;
		const text = item.text.trim().slice(0, MIND_MAP_COMMENT_LIMIT);
		if (text) comments.set(item.id, {id: item.id, text});
	}
	return comments.size ? [...comments.values()] : undefined;
}

export function parseMindMap(raw: string | null): MindMapTopic[] {
	try {
		const parsed: unknown = JSON.parse(raw ?? "null");
		if (!Array.isArray(parsed)) return newMindMap();
		const byId = new Map<string, MindMapTopic>();
		for (const topic of parsed.slice(0, MIND_MAP_MAX_NODES)) {
			if (!isStoredTopic(topic) || byId.has(topic.id)) continue;
			const offset = topic.offset;
			const comments = parseStoredComments(upgradeMindMapTopic(topic).comments);
			byId.set(topic.id, {
				id: topic.id,
				parentId: topic.parentId,
				label: topic.label.trim().slice(0, MIND_MAP_LABEL_LIMIT) || "新主题",
				...(comments ? {comments} : {}),
				side: topic.side === "left" || topic.side === "right" ? topic.side : undefined,
				collapsed: topic.parentId !== null && topic.collapsed === true,
				offset: offset && Number.isFinite(offset.x) && Number.isFinite(offset.y)
					? {x: offset.x, y: offset.y} : undefined
			});
		}
		const roots = [...byId.values()].filter(({parentId}) => parentId === null);
		if (roots.length !== 1) return newMindMap();
		const root = roots[0]!;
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
	const parent = topics.find((topic) => topic.id === parentId);
	if (topics.length >= MIND_MAP_MAX_NODES || !parent || topics.some((topic) => topic.id === id)) return topics;
	const parentTopics = topics.map((topic) => topic.id === parentId && topic.collapsed ? {...topic, collapsed: false} : topic);
	const index = topics.findIndex((topic) => topic.id === afterId && topic.parentId === parentId);
	let side: MindMapSide | undefined;
	if (parent.parentId === null) {
		const branches = topics.filter((topic) => topic.parentId === parentId);
		const left = branches.filter((branch) => branch.side === "left").length;
		side = index >= 0 ? topics[index]?.side ?? "right" : rootSide ?? (left < branches.length - left ? "left" : "right");
	}
	const next = {id, parentId, label: "新主题", side};
	if (index < 0) return [...parentTopics, next];
	return [...parentTopics.slice(0, index + 1), next, ...parentTopics.slice(index + 1)];
}

export function removeMindMapBranch(topics: MindMapTopic[], id: string): MindMapTopic[] {
	if (!topics.some((topic) => topic.id === id && topic.parentId !== null)) return topics;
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

export function layoutMindMap(
	topics: MindMapTopic[], drag?: {id: string; position: Point}, heights?: ReadonlyMap<string, number>
): PositionedTopic[] {
	const descendants = byParent(topics);
	const branchHeights = new Map<string, number>();
	const visible: PositionedTopic[] = [];
	const root = topics.find((topic) => topic.parentId === null)!;
	const roots = descendants.get(root.id) ?? [];
	const rootPosition = drag?.id === root.id ? drag.position : root.offset ?? {x: 0, y: 0};
	const heightOf = (topic: MindMapTopic) => heights?.get(topic.id) ?? mindMapTopicSize(topic.parentId === null).height;
	visible.push({...root, height: heightOf(root), position: rootPosition, direction: "right", branch: -1, hasChildren: roots.length > 0});

	const stackHeight = (items: MindMapTopic[]) =>
		items.reduce((sum, item) => sum + branchHeights.get(item.id)!, 0) + Math.max(0, items.length - 1) * VERTICAL_GAP;

	const measure = (topic: MindMapTopic): void => {
		const children = topic.collapsed ? [] : descendants.get(topic.id) ?? [];
		children.forEach(measure);
		branchHeights.set(topic.id, Math.max(heightOf(topic), stackHeight(children)));
	};

	const placeChildren = (items: MindMapTopic[], parent: Point, direction: MindMapSide, branch?: number) => {
		const x = parent.x + HORIZONTAL_GAP * (direction === "right" ? 1 : -1);
		let y = parent.y - stackHeight(items) / 2;
		for (const topic of items) {
			const height = branchHeights.get(topic.id)!;
			place(topic, {x, y: y + height / 2}, direction, branch ?? roots.indexOf(topic));
			y += height + VERTICAL_GAP;
		}
	};

	const place = (topic: MindMapTopic, base: Point, direction: MindMapSide, branch: number) => {
		const children = descendants.get(topic.id) ?? [];
		const offset = topic.offset ?? {x: 0, y: 0};
		const position = drag?.id === topic.id ? drag.position : {x: base.x + offset.x, y: base.y + offset.y};
		visible.push({...topic, height: heightOf(topic), position, direction, branch, hasChildren: children.length > 0});
		if (!topic.collapsed) placeChildren(children, position, direction, branch);
	};

	for (const side of ["left", "right"] as const) {
		const branches = roots.filter((topic) => (topic.side ?? "right") === side);
		branches.forEach(measure);
		placeChildren(branches, rootPosition, side);
	}
	return visible;
}
