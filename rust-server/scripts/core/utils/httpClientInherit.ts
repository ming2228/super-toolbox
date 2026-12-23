import {getCollection, getFolder, getRequest, getRequestCase} from "./httpClientStore.js";
import {resolveOps} from "./httpClientOps.js";
import type {HttpKvItem, HttpOp} from "./httpClientTypes.js";

export type InheritKind = "pre" | "post" | "headers";

export type InheritAncestor = {
	id: string;
	kind: "collection" | "folder";
	name: string;
	preOps: HttpOp[];
	postOps: HttpOp[];
	headers: HttpKvItem[];
	skipInheritPre: string[];
	skipInheritPost: string[];
	skipInheritHeaders: string[];
};

export type ResolvedInherit = {
	preOps: HttpOp[];
	postOps: HttpOp[];
	headers: HttpKvItem[];
};

type SkipNode = {
	skipInheritPre: string[];
	skipInheritPost: string[];
	skipInheritHeaders: string[];
};

function httpError(statusCode: number, message: string): Error {
	const err = new Error(message) as Error & {statusCode: number};
	err.statusCode = statusCode;
	return err;
}

function skipListFor(node: SkipNode, kind: InheritKind): string[] {
	if (kind === "pre") return node.skipInheritPre;
	if (kind === "post") return node.skipInheritPost;
	return node.skipInheritHeaders;
}

/** pathNodes: from N toward A (including N, excluding A). */
function ancestorEffective(
	kind: InheritKind,
	ancestorId: string,
	pathNodes: SkipNode[]
): boolean {
	for (const node of pathNodes) {
		if (skipListFor(node, kind).includes(ancestorId)) return false;
	}
	return true;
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

export function listAncestorsForRequest(requestId: string): InheritAncestor[] {
	const req = getRequest(requestId);
	const col = getCollection(req.collectionId);
	const folders: InheritAncestor[] = [];
	const seen = new Set<string>();
	let folderId = req.folderId;
	while (folderId) {
		if (seen.has(folderId)) break;
		seen.add(folderId);
		const folder = getFolder(folderId);
		folders.push({
			id: folder.id,
			kind: "folder",
			name: folder.name,
			preOps: folder.preOps,
			postOps: folder.postOps,
			headers: folder.headers,
			skipInheritPre: folder.skipInheritPre,
			skipInheritPost: folder.skipInheritPost,
			skipInheritHeaders: folder.skipInheritHeaders
		});
		folderId = folder.parentId;
	}
	folders.reverse();
	return [
		{
			id: col.id,
			kind: "collection",
			name: col.name,
			preOps: col.preOps,
			postOps: col.postOps,
			headers: col.headers,
			skipInheritPre: [],
			skipInheritPost: [],
			skipInheritHeaders: []
		},
		...folders
	];
}

function pathNodesToAncestor(req: SkipNode, ancestors: InheritAncestor[], ancestorIndex: number): SkipNode[] {
	const below = ancestors.slice(ancestorIndex + 1).reverse();
	return [req, ...below];
}

function effectiveAncestors(
	kind: InheritKind,
	req: SkipNode,
	ancestors: InheritAncestor[]
): InheritAncestor[] {
	return ancestors.filter((ancestor, index) =>
		ancestorEffective(kind, ancestor.id, pathNodesToAncestor(req, ancestors, index))
	);
}

export function resolveRequestInherit(requestId: string, caseId?: string | null, requestHeaders?: HttpKvItem[]): ResolvedInherit {
	const req = getRequest(requestId);
	const ancestors = listAncestorsForRequest(requestId);

	let casePre: HttpOp[] = [];
	let casePost: HttpOp[] = [];
	let caseHeaders: HttpKvItem[] | undefined;
	if (caseId) {
		const cse = getRequestCase(caseId);
		if (cse.requestId !== requestId) throw httpError(400, "用例不属于该请求");
		casePre = cse.preOps;
		casePost = cse.postOps;
		caseHeaders = cse.headers;
	}

	const preAncestors = effectiveAncestors("pre", req, ancestors);
	const postAncestors = effectiveAncestors("post", req, ancestors);
	const headerAncestors = effectiveAncestors("headers", req, ancestors);

	const preOps = [...preAncestors.flatMap((a) => a.preOps), ...req.preOps, ...casePre];
	const postOps = [
		...casePost,
		...req.postOps,
		...postAncestors
			.slice()
			.reverse()
			.flatMap((a) => a.postOps)
	];
	const headerLayers: HttpKvItem[][] = [
		...headerAncestors.map((a) => a.headers),
		caseHeaders !== undefined ? req.headers : (requestHeaders ?? req.headers),
		...(caseHeaders !== undefined ? [requestHeaders ?? caseHeaders] : [])
	];
	return {
		preOps,
		postOps,
		headers: mergeHeaderLayers(headerLayers)
	};
}

export type PreOpChainItem = {
	source: "collection" | "folder" | "request" | "case";
	sourceId: string;
	sourceName: string;
	opIndex: number;
	op: HttpOp;
	fingerprint: string;
};

function chainItemsFromOps(
	source: PreOpChainItem["source"],
	sourceId: string,
	sourceName: string,
	ops: HttpOp[]
): PreOpChainItem[] {
	return ops.map((op, opIndex) => ({
		source,
		sourceId,
		sourceName,
		opIndex,
		op,
		fingerprint: JSON.stringify(op)
	}));
}

export function listPreOpChain(requestId: string, caseId?: string | null): PreOpChainItem[] {
	const req = getRequest(requestId);
	const ancestors = listAncestorsForRequest(requestId);
	const preAncestors = effectiveAncestors("pre", req, ancestors);
	const items: PreOpChainItem[] = [];
	for (const ancestor of preAncestors) {
		items.push(...chainItemsFromOps(ancestor.kind, ancestor.id, ancestor.name, ancestor.preOps));
	}
	items.push(
		...chainItemsFromOps("request", req.id, req.name, resolveOps(req.preOps, req.preScript))
	);
	if (caseId) {
		const cse = getRequestCase(caseId);
		if (cse.requestId !== requestId) throw httpError(400, "用例不属于该请求");
		items.push(
			...chainItemsFromOps("case", cse.id, cse.name, resolveOps(cse.preOps, cse.preScript))
		);
	}
	return items;
}

export function listPostOpChain(requestId: string, caseId?: string | null): PreOpChainItem[] {
	const req = getRequest(requestId);
	const ancestors = listAncestorsForRequest(requestId);
	const postAncestors = effectiveAncestors("post", req, ancestors);
	const items: PreOpChainItem[] = [];
	// Loadtest post inheritance is plan-mandated collection → request → case, like pre;
	// single-send post execution differs by running inner → outer.
	for (const ancestor of postAncestors) {
		items.push(...chainItemsFromOps(ancestor.kind, ancestor.id, ancestor.name, ancestor.postOps));
	}
	items.push(
		...chainItemsFromOps("request", req.id, req.name, resolveOps(req.postOps, req.postScript))
	);
	if (caseId) {
		const cse = getRequestCase(caseId);
		if (cse.requestId !== requestId) throw httpError(400, "用例不属于该请求");
		items.push(
			...chainItemsFromOps("case", cse.id, cse.name, resolveOps(cse.postOps, cse.postScript))
		);
	}
	return items;
}
