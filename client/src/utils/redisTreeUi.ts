import type {DataNode} from "antd/es/tree";
import type {Key} from "react";

export const LOAD_MORE_KEY_PREFIX = "load-more:";

export function folderNodeKey(prefixPath: string[], name: string): string {
	// "/" separates tree nodes, but it may also be part of a single Redis segment.
	const path = [...prefixPath, name].map(part => part.replaceAll("%", "%25").replaceAll("/", "%2F"));
	return "folder:" + path.join("/");
}

export function parseFolderNodeKey(key: string): {prefixPath: string[]; name: string} | null {
	if (!key.startsWith("folder:")) return null;
	const parts = key.slice("folder:".length).split("/").map(part => part.replaceAll("%2F", "/").replaceAll("%25", "%"));
	if (parts.includes("")) return null;
	return {prefixPath: parts.slice(0, -1), name: parts[parts.length - 1]};
}

export function rootLoadMoreKey(): string {
	return `${LOAD_MORE_KEY_PREFIX}root`;
}

export function scanNodesToDataNodes(
	nodes: RedisTool.ScanTreeNode[],
	prefixPath: string[],
	options: {hasMore: boolean; loadMoreKey?: string}
): DataNode[] {
	const children: DataNode[] = nodes.map((n) => {
		if (n.type === "folder") {
			return {
				key: folderNodeKey(prefixPath, n.name),
				title: n.name,
				isLeaf: false
			};
		}
		return {
			key: `leaf:${n.key}`,
			title: n.key,
			isLeaf: true,
			...(n.keyType !== undefined ? {keyType: n.keyType} : {}),
			...(n.ttl !== undefined ? {ttl: n.ttl} : {})
		};
	});
	if (options.hasMore && options.loadMoreKey) {
		children.push({
			key: options.loadMoreKey,
			title: "加载更多",
			isLeaf: true,
			selectable: false,
			disableCheckbox: true
		});
	}
	return children;
}

export function isLeafTreeKey(nodeKey: string): boolean {
	return nodeKey.startsWith("leaf:");
}

export function redisKeyFromLeafNodeKey(nodeKey: string): string {
	return nodeKey.slice(5);
}

export function removeLeafKeysFromTree(tree: DataNode[], redisKeys: string[]): DataNode[] {
	const removeSet = new Set(redisKeys.map((k) => `leaf:${k}`));
	const walk = (nodes: DataNode[]): DataNode[] =>
		nodes
			.filter((node) => !removeSet.has(String(node.key)))
			.map((node) => {
				if (!node.children) return node;
				return {...node, children: walk(node.children as DataNode[])};
			});
	return walk(tree);
}

export function collectLeafRedisKeysFromChecked(checkedKeys: Key[]): string[] {
	return checkedKeys
		.map(String)
		.filter(isLeafTreeKey)
		.map(redisKeyFromLeafNodeKey);
}

/** 文件夹下当前已加载的叶子节点（不含尚未 SCAN 出来的 key） */
export function collectLoadedDescendantLeafKeys(tree: DataNode[], folderKey: string): string[] {
	const node = findTreeNode(tree, folderKey);
	if (!node) return [];
	const out: string[] = [];
	const walk = (nodes: DataNode[] | undefined) => {
		if (!nodes) return;
		for (const child of nodes) {
			const k = String(child.key);
			if (isLeafTreeKey(k)) out.push(k);
			else if (k.startsWith("folder:")) walk(child.children as DataNode[] | undefined);
		}
	};
	walk(node.children as DataNode[] | undefined);
	return out;
}

/** 追加加载：去掉旧的「加载更多」再拼接 */
export function mergeAppendTreeChildren(
	prev: DataNode[],
	incoming: DataNode[],
	loadMoreKey: string
): DataNode[] {
	const withoutLoadMore = prev.filter(n => String(n.key) !== loadMoreKey);
	return [...withoutLoadMore, ...incoming];
}

/** 判断 child 是否为 ancestor 下的子文件夹（不含自身） */
export function isDescendantFolderNodeKey(ancestorKey: string, childKey: string): boolean {
	if (!childKey.startsWith("folder:") || childKey === ancestorKey) return false;
	return childKey.startsWith(`${ancestorKey}/`);
}

/** 按路径深度排序，浅层先刷新 */
export function sortFolderNodeKeysByDepth(keys: string[]): string[] {
	return [...keys].sort((a, b) => a.length - b.length);
}

export function collectFolderKeysInTree(tree: DataNode[]): Set<string> {
	const keys = new Set<string>();
	const walk = (nodes: DataNode[]) => {
		for (const node of nodes) {
			const k = String(node.key);
			if (k.startsWith("folder:")) keys.add(k);
			if (node.children) walk(node.children as DataNode[]);
		}
	};
	walk(tree);
	return keys;
}

export function findTreeNode(tree: DataNode[], nodeKey: string): DataNode | null {
	for (const node of tree) {
		if (String(node.key) === nodeKey) return node;
		if (node.children) {
			const found = findTreeNode(node.children as DataNode[], nodeKey);
			if (found) return found;
		}
	}
	return null;
}

/** 刷新后该文件夹下无任何 key（无子节点、或仅剩空的子文件夹） */
export function isFolderEmptyAfterRefresh(tree: DataNode[], folderKey: string): boolean {
	const node = findTreeNode(tree, folderKey);
	if (!node) return true;
	const children = (node.children as DataNode[] | undefined) ?? [];
	const content = children.filter((c) => !String(c.key).startsWith(LOAD_MORE_KEY_PREFIX));
	if (content.length === 0) return true;
	if (content.some((c) => String(c.key).startsWith("leaf:"))) return false;
	return content.every((c) => {
		const k = String(c.key);
		if (!k.startsWith("folder:")) return false;
		return isFolderEmptyAfterRefresh(tree, k);
	});
}

/** 刷新后是否应收起：子文件夹看是否无 key；被刷新的文件夹仅当完全没有子节点时收起 */
export function shouldCollapseFolderAfterRefresh(
	tree: DataNode[],
	folderKey: string,
	refreshRootKey: string
): boolean {
	if (folderKey !== refreshRootKey) {
		return isFolderEmptyAfterRefresh(tree, folderKey);
	}
	const node = findTreeNode(tree, folderKey);
	if (!node) return true;
	const children = (node.children as DataNode[] | undefined) ?? [];
	const content = children.filter((c) => !String(c.key).startsWith(LOAD_MORE_KEY_PREFIX));
	return content.length === 0;
}

/** 刷新子树后：收起无 key 的文件夹及其下仍展开的子级 */
export function pruneExpandedKeysAfterSubtreeReload(
	expandedKeys: Key[],
	tree: DataNode[],
	refreshRootKey: string
): Key[] {
	const emptyFolders = new Set<string>();
	for (const fk of collectFolderKeysInTree(tree)) {
		if (fk !== refreshRootKey && !isDescendantFolderNodeKey(refreshRootKey, fk)) continue;
		if (shouldCollapseFolderAfterRefresh(tree, fk, refreshRootKey)) emptyFolders.add(fk);
	}
	if (shouldCollapseFolderAfterRefresh(tree, refreshRootKey, refreshRootKey)) {
		emptyFolders.add(refreshRootKey);
	}

	return expandedKeys.filter((k) => {
		const s = String(k);
		if (!s.startsWith("folder:")) return true;
		if (!collectFolderKeysInTree(tree).has(s)) return false;
		for (const empty of emptyFolders) {
			if (s === empty || isDescendantFolderNodeKey(empty, s)) return false;
		}
		return true;
	});
}

/** 在 expandedKeys 中找出某文件夹下已展开的子文件夹（任意深度，按浅→深排序） */
export function getExpandedDescendantFolderKeys(
	ancestorKey: string,
	expandedKeys: Key[]
): string[] {
	const descendants = expandedKeys
		.map(String)
		.filter((k) => isDescendantFolderNodeKey(ancestorKey, k));
	return sortFolderNodeKeysByDepth(descendants);
}

export function updateNodeChildren(
	tree: DataNode[],
	parentKey: string,
	newChildren: DataNode[],
	append: boolean,
	loadMoreKey: string
): DataNode[] {
	const walk = (nodes: DataNode[]): DataNode[] =>
		nodes.map((node) => {
			if (String(node.key) === parentKey) {
				const prevChildren = (node.children ?? []) as DataNode[];
				const children = append
					? mergeAppendTreeChildren(prevChildren, newChildren, loadMoreKey)
					: newChildren;
				// 勿设 children: []，否则 Tree 认为已加载，展开后不会再次 loadData
				return {
					...node,
					children: children.length > 0 ? children : undefined,
					isLeaf: false
				};
			}
			if (node.children) {
				return {...node, children: walk(node.children as DataNode[])};
			}
			return node;
		});
	return walk(tree);
}
