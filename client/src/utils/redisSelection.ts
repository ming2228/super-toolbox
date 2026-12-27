import type {DataNode} from "antd/es/tree";
import {resolveDelimiter} from "./redisKeyTree.ts";
import {isLeafTreeKey, parseFolderNodeKey, redisKeyFromLeafNodeKey} from "./redisTreeUi.ts";

export type RedisSelection = {
	prefixes?: string[];
	folders: {path: string[]; selected: boolean}[];
	keys: {key: string; selected: boolean}[];
};

export function emptySelection(): RedisSelection {
	return {folders: [], keys: []};
}

function inherited(folders: RedisSelection["folders"], key: string, delimiter: string) {
	let depth = 0;
	let selected = false;
	for (const rule of folders) {
		if (rule.path.length > depth && key.startsWith(rule.path.join(delimiter) + delimiter)) {
			depth = rule.path.length;
			selected = rule.selected;
		}
	}
	return selected;
}

export function isRedisKeySelected(selection: RedisSelection, key: string, delimiter: string) {
	return selection.keys.find(rule => rule.key === key)?.selected
		?? inherited(selection.folders, key, resolveDelimiter(delimiter));
}

// Store only changes relative to a parent. Selecting a folder never enumerates its keys.
export function toggleSelection(selection: RedisSelection, nodeKey: string, checked: boolean, delimiter: string): RedisSelection {
	const sep = resolveDelimiter(delimiter);
	if (isLeafTreeKey(nodeKey)) {
		const key = redisKeyFromLeafNodeKey(nodeKey);
		const keys = selection.keys.filter(rule => rule.key !== key);
		if (checked !== inherited(selection.folders, key, sep)) keys.push({key, selected: checked});
		return {folders: selection.folders, keys};
	}
	const folder = parseFolderNodeKey(nodeKey);
	if (!folder) return selection;
	const path = [...folder.prefixPath, folder.name];
	const prefix = path.join(sep) + sep;
	const folders = selection.folders.filter(rule => !path.every((part, i) => rule.path[i] === part));
	const keys = selection.keys.filter(rule => !rule.key.startsWith(prefix));
	if (checked !== inherited(folders, prefix, sep)) folders.push({path, selected: checked});
	return {folders, keys};
}

// Project the rules onto the currently loaded tree. An exception still counts
// towards half-checks even when its row is not loaded after a refresh.
export function selectionChecks(selection: RedisSelection, tree: DataNode[], delimiter: string) {
	const checked: string[] = [];
	const halfChecked: string[] = [];
	if (!selection.folders.length && !selection.keys.length) return {checked, halfChecked};
	const sep = resolveDelimiter(delimiter);
	const folders = new Map<string, boolean>();
	const keys = new Map<string, boolean>();
	const partial = new Set<string>();
	const markParents = (name: string) => {
		for (let i = name.indexOf(sep); i >= 0; i = name.indexOf(sep, i + sep.length)) partial.add(name.slice(0, i));
	};
	for (const {path, selected} of selection.folders) {
		const name = path.join(sep);
		folders.set(name, selected);
		markParents(name);
	}
	for (const {key, selected} of selection.keys) {
		keys.set(key, selected);
		markParents(key);
	}
	const visit = (nodes: DataNode[], parent: boolean) => {
		for (const node of nodes) {
			const nodeKey = String(node.key);
			if (isLeafTreeKey(nodeKey)) {
				if (keys.get(redisKeyFromLeafNodeKey(nodeKey)) ?? parent) checked.push(nodeKey);
				continue;
			}
			const folder = parseFolderNodeKey(nodeKey);
			if (!folder) continue;
			const name = [...folder.prefixPath, folder.name].join(sep);
			const selected = folders.get(name) ?? parent;
			if (partial.has(name)) halfChecked.push(nodeKey);
			else if (selected) checked.push(nodeKey);
			if (node.children) visit(node.children, selected);
		}
	};
	visit(tree, false);
	return {checked, halfChecked};
}
