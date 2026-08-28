import type {HttpCollection, HttpFolder, HttpKvItem, HttpOp} from "../../http/httpClient.ts";

export type SkipHolder = {
	skipInheritPre: string[];
	skipInheritPost: string[];
	skipInheritHeaders: string[];
};

export type InheritKind = "pre" | "post" | "headers";

export type AncestorLayer = SkipHolder & {
	id: string;
	kind: "collection" | "folder";
	name: string;
	preOps: HttpOp[];
	postOps: HttpOp[];
	headers: HttpKvItem[];
};

export type InheritPreviewGroupData = {
	id: string;
	title: string;
	blockedByAncestor: boolean;
	inherited: boolean;
	ops?: HttpOp[];
	headers?: HttpKvItem[];
	phase?: "pre" | "post";
};

export function ancestorEffective(
	kind: "pre" | "post" | "headers",
	ancestorId: string,
	pathNodes: SkipHolder[]
): boolean {
	const key =
		kind === "pre" ? "skipInheritPre" : kind === "post" ? "skipInheritPost" : "skipInheritHeaders";
	return pathNodes.every((n) => !n[key].includes(ancestorId));
}

export function mergeHeaderLayers(layers: HttpKvItem[][]): HttpKvItem[] {
	const byKey = new Map<string, HttpKvItem>();
	for (const layer of layers) {
		for (const item of layer) {
			if (item.enabled === false) continue;
			const key = item.key.trim();
			if (!key) continue;
			byKey.set(key.toLowerCase(), {...item, key});
		}
	}
	return [...byKey.values()];
}

export function emptySkip(): SkipHolder {
	return {skipInheritPre: [], skipInheritPost: [], skipInheritHeaders: []};
}

export function skipFrom(node: Partial<SkipHolder> | null | undefined): SkipHolder {
	return {
		skipInheritPre: node?.skipInheritPre ?? [],
		skipInheritPost: node?.skipInheritPost ?? [],
		skipInheritHeaders: node?.skipInheritHeaders ?? []
	};
}

export function skipKey(kind: InheritKind): keyof SkipHolder {
	if (kind === "pre") return "skipInheritPre";
	if (kind === "post") return "skipInheritPost";
	return "skipInheritHeaders";
}

export function toggleSkipList(list: string[], ancestorId: string, inherited: boolean): string[] {
	if (inherited) return list.filter((id) => id !== ancestorId);
	return list.includes(ancestorId) ? list : [...list, ancestorId];
}

export function listAncestorLayers(
	collection: HttpCollection | undefined,
	folders: HttpFolder[],
	startFolderId: string | null
): AncestorLayer[] {
	const byId = new Map(folders.map((f) => [f.id, f]));
	const chain: HttpFolder[] = [];
	const seen = new Set<string>();
	let folderId = startFolderId;
	while (folderId) {
		if (seen.has(folderId)) break;
		seen.add(folderId);
		const folder = byId.get(folderId);
		if (!folder) break;
		chain.push(folder);
		folderId = folder.parentId;
	}
	chain.reverse();
	const folderLayers: AncestorLayer[] = chain.map((f) => ({
		id: f.id,
		kind: "folder",
		name: f.name,
		preOps: f.preOps ?? [],
		postOps: f.postOps ?? [],
		headers: f.headers ?? [],
		...skipFrom(f)
	}));
	if (!collection) return folderLayers;
	return [
		{
			id: collection.id,
			kind: "collection",
			name: collection.name,
			preOps: collection.preOps ?? [],
			postOps: collection.postOps ?? [],
			headers: collection.headers ?? [],
			...emptySkip()
		},
		...folderLayers
	];
}

export function inheritGroupHasContent(
	group: Pick<InheritPreviewGroupData, "ops" | "headers">,
	kind: InheritKind
): boolean {
	if (kind === "headers") return (group.headers?.length ?? 0) > 0;
	return (group.ops?.length ?? 0) > 0;
}

export function buildInheritPreviewGroups(
	ancestors: AncestorLayer[],
	kind: InheritKind,
	self: SkipHolder
): InheritPreviewGroupData[] {
	return ancestors.map((ancestor, index) => {
		const between = ancestors.slice(index + 1).reverse();
		const inherited = ancestorEffective(kind, ancestor.id, [self, ...between]);
		const blockedByAncestor = !ancestorEffective(kind, ancestor.id, between);
		return {
			id: ancestor.id,
			title: ancestor.kind === "collection" ? `合集「${ancestor.name}」` : `文件夹「${ancestor.name}」`,
			blockedByAncestor,
			inherited,
			ops: kind === "headers" ? undefined : kind === "pre" ? ancestor.preOps : ancestor.postOps,
			headers: kind === "headers" ? ancestor.headers : undefined,
			phase: kind === "headers" ? undefined : kind
		};
	});
}

export function requestLayerGroup(
	layer: {id: string; name: string; preOps: HttpOp[]; postOps: HttpOp[]; headers: HttpKvItem[]},
	kind: InheritKind
): InheritPreviewGroupData {
	return {
		id: layer.id,
		title: `请求「${layer.name}」`,
		blockedByAncestor: false,
		inherited: true,
		ops: kind === "headers" ? undefined : kind === "pre" ? layer.preOps : layer.postOps,
		headers: kind === "headers" ? layer.headers : undefined,
		phase: kind === "headers" ? undefined : kind
	};
}
