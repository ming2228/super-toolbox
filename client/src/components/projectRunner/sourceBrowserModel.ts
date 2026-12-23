import type {Entry} from "./debugApi";

export type SourceNode = {key: string; title: string; isLeaf: boolean; children?: SourceNode[]};

// Keep the first package as the key so expanding a lazy node never changes its identity.
export function packageNodes(directories: Map<string, Entry[]>, path = ""): SourceNode[] {
	return (directories.get(path) ?? []).map(({directory, name, path: key}) => {
		let end = key;
		let entries = directories.get(end);
		while (entries?.length === 1 && entries[0].directory) {
			name += "." + entries[0].name;
			end = entries[0].path;
			entries = directories.get(end);
		}
		return {key, title: name, isLeaf: !directory, children: entries && packageNodes(directories, end)};
	});
}

export async function readPackage(path: string, read: (path: string) => Promise<Entry[]>) {
	let children = await read(path);
	while (children.length === 1 && children[0].directory) children = await read(children[0].path);
	return children;
}

export async function locateFile(file: string, read: (path: string) => Promise<Entry[]>) {
	const keys: string[] = [];
	let entries = await read("");
	while (true) {
		const entry = entries.find(e => e.directory ? file.startsWith(e.path + "/") : e.path === file);
		if (!entry) throw new Error("未找到当前文件，请刷新目录");
		if (!entry.directory) return keys;
		keys.push(entry.path);
		entries = await readPackage(entry.path, read);
	}
}

export function groupFiles<T extends {module: string; path: string}>(items: T[]) {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const key = JSON.stringify([item.module, item.path]);
		const group = groups.get(key);
		if (group) group.push(item);
		else groups.set(key, [item]);
	}
	return [...groups.values()];
}
