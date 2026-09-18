import type {Key} from "react";
import type {DataNode} from "antd/es/tree";

export const ALL_COLLECTIONS = "__all__";

export type SearchNode = DataNode & {searchText?: string};

export function filterTreeByScope(nodes: SearchNode[], collectionId: string): SearchNode[] {
	if (!collectionId || collectionId === ALL_COLLECTIONS) return nodes;
	const loadtest = nodes.find((n) => String(n.key) === treeKey("loadtest", "root"));
	const collections = nodes.filter((n) => String(n.key) === treeKey("collection", collectionId));
	return loadtest ? [loadtest, ...collections] : collections;
}

export function filterTreeNodes(nodes: SearchNode[], query: string): SearchNode[] {
	const q = query.trim().toLowerCase();
	if (!q) return nodes;
	const out: SearchNode[] = [];
	for (const node of nodes) {
		if (String(node.key).startsWith("history:")) continue;
		const haystack = (node.searchText ?? String(node.title ?? "")).toLowerCase();
		if (haystack.includes(q)) {
			out.push(node);
			continue;
		}
		const children = filterTreeNodes((node.children ?? []) as SearchNode[], query);
		if (children.length) out.push({...node, children});
	}
	return out;
}

export function collectExpandableKeys(nodes: SearchNode[]): Key[] {
	const keys: Key[] = [];
	for (const n of nodes) {
		if (n.children?.length) {
			keys.push(n.key);
			keys.push(...collectExpandableKeys(n.children as SearchNode[]));
		}
	}
	return keys;
}

export type FolderLink = {id: string; parentId: string | null};

export function keysToRevealSelection(opts: {
	collectionId: string | null;
	folderId: string | null;
	requestId: string | null;
	caseId: string | null;
	historyId: string | null;
	loadtestId?: string | null;
	folders: FolderLink[];
}): Key[] {
	if (opts.loadtestId) return [treeKey("loadtest", "root")];
	if (opts.historyId) return [treeKey("history", "root")];
	if (!opts.collectionId) return [];
	const keys: Key[] = [`collection:${opts.collectionId}`];
	if (opts.folderId) {
		const byId = new Map(opts.folders.map((f) => [f.id, f]));
		const chain: string[] = [];
		let cur: string | null = opts.folderId;
		const seen = new Set<string>();
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			chain.push(cur);
			cur = byId.get(cur)?.parentId ?? null;
		}
		for (const id of chain.reverse()) keys.push(`folder:${id}`);
	}
	if (opts.requestId || opts.caseId) {
		if (opts.requestId) keys.push(`request:${opts.requestId}`);
	}
	return keys;
}

export function mergeExpandedKeys(base: Key[], extra: Key[]): Key[] {
	const seen = new Set(base.map(String));
	const out = [...base];
	for (const k of extra) {
		if (seen.has(String(k))) continue;
		seen.add(String(k));
		out.push(k);
	}
	return out;
}

export const HTTP_TREE_ITEM_HEIGHT = 28;

export type HttpTreeCollection = {id: string; name: string};
export type HttpTreeFolder = {id: string; parentId: string | null; name: string};
export type HttpTreeRequest = {
	id: string;
	name: string;
	method: string;
	url: string;
	folderId: string | null;
	cases?: {id: string; name: string}[];
};
export type HttpTreeHistoryItem = {id: string; method: string; url: string};

function treeKey(kind: string, id: string): string {
	return `${kind}:${id}`;
}

function ellipsisUrl(url: string, max = 48): string {
	return url.length > max ? `${url.slice(0, max)}…` : url;
}

function childrenByParent<T>(items: T[], parentOf: (item: T) => string | null): Map<string | null, T[]> {
	const map = new Map<string | null, T[]>();
	for (const item of items) {
		const parentId = parentOf(item);
		const list = map.get(parentId);
		if (list) list.push(item);
		else map.set(parentId, [item]);
	}
	return map;
}

export type HttpTreeLoadtest = {id: string; name: string};

export function buildHttpClientTree(opts: {
	loadtests?: HttpTreeLoadtest[];
	collections: HttpTreeCollection[];
	trees: Record<string, {folders: HttpTreeFolder[]; requests: HttpTreeRequest[]}>;
	history: HttpTreeHistoryItem[];
}): SearchNode[] {
	const buildFolder = (collectionId: string, parentId: string | null): SearchNode[] => {
		const tree = opts.trees[collectionId] ?? {folders: [], requests: []};
		const foldersByParent = childrenByParent(tree.folders, (f) => f.parentId);
		const requestsByFolder = childrenByParent(tree.requests, (r) => r.folderId);
		const walk = (folderId: string | null): SearchNode[] => [
			...(foldersByParent.get(folderId) ?? []).map((f) => ({
				key: treeKey("folder", f.id),
				title: f.name,
				searchText: f.name,
				isLeaf: false,
				children: walk(f.id)
			})),
			...(requestsByFolder.get(folderId) ?? []).map((r) => ({
				key: treeKey("request", r.id),
				title: `${r.method} ${r.name}`,
				searchText: `${r.method} ${r.name} ${r.url}`,
				isLeaf: false,
				children: (r.cases ?? []).map((cse) => ({
					key: treeKey("case", cse.id),
					title: cse.name,
					searchText: cse.name,
					isLeaf: true
				}))
			}))
		];
		return walk(parentId);
	};
	return [
		{
			key: treeKey("loadtest", "root"),
			title: "压测",
			searchText: "压测",
			isLeaf: false,
			children: (opts.loadtests ?? []).map((item) => ({
				key: treeKey("loadtest", item.id),
				title: item.name,
				searchText: item.name,
				isLeaf: true
			}))
		},
		{
			key: treeKey("history", "root"),
			title: "历史请求",
			searchText: "历史请求",
			isLeaf: false,
			children: opts.history.map((item) => ({
				key: treeKey("historyItem", item.id),
				title: `${item.method} ${ellipsisUrl(item.url)}`,
				searchText: `${item.method} ${item.url}`,
				isLeaf: true
			}))
		},
		...opts.collections.map((col) => ({
			key: treeKey("collection", col.id),
			title: col.name,
			searchText: col.name,
			isLeaf: false,
			children: buildFolder(col.id, null)
		}))
	];
}
