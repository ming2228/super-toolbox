import type {
	PortableCase,
	PortableCollection,
	PortableFolder,
	PortableFormItem,
	PortableKv,
	PortableRequest,
	PortableVar
} from "./httpClientPortable.js";

const VAR_REF_RE = /\{\{\s*[^{}\s]+\s*\}\}/;

export function mergeSwaggerVariables(existing: PortableVar[], incoming: PortableVar[]): PortableVar[] {
	const existingByKey = new Map<string, PortableVar>();
	for (const item of existing) {
		const key = String(item.key ?? "").trim();
		if (!key || existingByKey.has(key)) continue;
		existingByKey.set(key, item);
	}
	return incoming.map((item) => {
		const key = String(item.key ?? "").trim();
		const prev = existingByKey.get(key);
		if (prev && VAR_REF_RE.test(String(prev.value ?? ""))) return prev;
		return item;
	});
}

export function swaggerRequestKey(method: string, url: string): string {
	const path = (url.split("?")[0] ?? "").trim() || "/";
	const normalized = path.replace(/\/+$/, "") || "/";
	return `${method.toUpperCase()}\n${normalized}`;
}

export function mergeKvBySpec(existing: PortableKv[], spec: PortableKv[]): PortableKv[] {
	const existingByKey = new Map<string, PortableKv>();
	for (const item of existing) {
		const key = String(item.key ?? "").trim();
		if (!key || existingByKey.has(key)) continue;
		existingByKey.set(key, item);
	}
	const out: PortableKv[] = [];
	for (const item of spec) {
		const key = String(item.key ?? "").trim();
		if (!key) continue;
		const prev = existingByKey.get(key);
		if (prev) {
			out.push({
				key,
				value: prev.value ?? "",
				enabled: prev.enabled ?? item.enabled ?? true,
				...(prev.remark ? {remark: prev.remark} : item.remark ? {remark: item.remark} : {})
			});
		} else {
			out.push({
				key,
				value: item.value ?? "",
				enabled: item.enabled ?? true,
				...(item.remark ? {remark: item.remark} : {})
			});
		}
	}
	return out;
}

export function mergeFormItems(existing: PortableFormItem[], spec: PortableFormItem[]): PortableFormItem[] {
	const existingByKey = new Map<string, PortableFormItem>();
	for (const item of existing) {
		const key = String(item.key ?? "").trim();
		if (!key || existingByKey.has(key)) continue;
		existingByKey.set(key, item);
	}
	const out: PortableFormItem[] = [];
	for (const item of spec) {
		const key = String(item.key ?? "").trim();
		if (!key) continue;
		const prev = existingByKey.get(key);
		const kind = item.kind === "file" ? "file" : "text";
		if (kind === "file") {
			out.push({
				...(prev?.id ? {id: prev.id} : item.id ? {id: item.id} : {}),
				key,
				kind: "file",
				value: "",
				enabled: prev?.enabled ?? item.enabled ?? true
			});
		} else if (prev) {
			out.push({
				...(prev.id ? {id: prev.id} : {}),
				key,
				kind: "text",
				value: prev.value ?? "",
				enabled: prev.enabled ?? item.enabled ?? true
			});
		} else {
			out.push({
				...(item.id ? {id: item.id} : {}),
				key,
				kind: "text",
				value: item.value ?? "",
				enabled: item.enabled ?? true
			});
		}
	}
	return out;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
	try {
		const value = JSON.parse(text || "null") as unknown;
		if (value != null && typeof value === "object" && !Array.isArray(value)) {
			return value as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

export function mergeJsonBody(existingText: string, specText: string, specKeys: string[] | null): string {
	if (specKeys == null) return "";
	if (specKeys.length === 0) return existingText !== "" ? existingText : specText;
	const existing = parseJsonObject(existingText) ?? {};
	const spec = parseJsonObject(specText) ?? {};
	const out: Record<string, unknown> = {};
	for (const key of specKeys) {
		if (Object.prototype.hasOwnProperty.call(existing, key)) out[key] = existing[key];
		else if (Object.prototype.hasOwnProperty.call(spec, key)) out[key] = spec[key];
		else out[key] = "";
	}
	return JSON.stringify(out, null, 2);
}

function mergeHeaders(existing: PortableKv[], spec: PortableKv[]): PortableKv[] {
	const seen = new Set<string>();
	const out: PortableKv[] = [];
	for (const item of existing) {
		const key = String(item.key ?? "").trim();
		if (!key) continue;
		out.push(item);
		seen.add(key);
	}
	for (const item of spec) {
		const key = String(item.key ?? "").trim();
		if (!key || seen.has(key)) continue;
		out.push({key, value: item.value ?? "", enabled: item.enabled ?? true});
		seen.add(key);
	}
	return out;
}

function mergeBody(existing: PortableRequest, spec: PortableRequest): {bodyMode: string; bodyText: string} {
	if (spec.bodyMode === "none") return {bodyMode: "none", bodyText: ""};
	const keys = spec.bodyParamKeys ?? [];
	const specHasJson = spec.bodyMode === "json" || parseJsonObject(spec.bodyText) != null;
	const existingHasJson = parseJsonObject(existing.bodyText) != null;
	if (specHasJson || existingHasJson) {
		return {
			bodyMode: spec.bodyMode,
			bodyText: mergeJsonBody(existing.bodyText, spec.bodyText, keys.length ? keys : [])
		};
	}
	return {
		bodyMode: spec.bodyMode,
		bodyText: existing.bodyText !== "" ? existing.bodyText : spec.bodyText
	};
}

function mergeCase(existing: PortableCase, spec: PortableRequest): PortableCase {
	const body = mergeBody(
		{
			name: existing.name,
			method: spec.method,
			url: spec.url,
			query: existing.query,
			headers: existing.headers,
			bodyMode: existing.bodyMode,
			bodyText: existing.bodyText,
			authMode: existing.authMode,
			auth: existing.auth,
			description: ""
		},
		spec
	);
	return {
		...existing,
		path: mergeKvBySpec(existing.path ?? [], spec.path ?? []),
		query: mergeKvBySpec(existing.query, spec.query),
		formItems: mergeFormItems(existing.formItems ?? [], spec.formItems ?? []),
		headers: mergeHeaders(existing.headers, spec.headers),
		bodyMode: body.bodyMode,
		bodyText: body.bodyText,
		bodyExample: existing.bodyExample || spec.bodyExample
	};
}

function mergeRequest(existing: PortableRequest, spec: PortableRequest): PortableRequest {
	const body = mergeBody(existing, spec);
	const native = existing.native;
	return {
		...spec,
		name: existing.name || spec.name,
		path: mergeKvBySpec(existing.path ?? [], spec.path ?? []),
		query: mergeKvBySpec(existing.query, spec.query),
		formItems: mergeFormItems(existing.formItems ?? [], spec.formItems ?? []),
		headers: mergeHeaders(existing.headers, spec.headers),
		bodyMode: body.bodyMode,
		bodyText: body.bodyText,
		bodyExample: existing.bodyExample || spec.bodyExample,
		authMode: existing.authMode && existing.authMode !== "none" ? existing.authMode : spec.authMode,
		auth: existing.authMode && existing.authMode !== "none" ? existing.auth : spec.auth,
		native: native
			? {
					...native,
					cases: (native.cases ?? []).map((cse) => mergeCase(cse, spec))
				}
			: spec.native
	};
}

type PoolItem = {key: string; req: PortableRequest; folderPath: string[]; used: boolean};

function flattenRequests(
	folders: PortableFolder[],
	requests: PortableRequest[],
	out: PoolItem[],
	folderPath: string[] = []
): void {
	for (const req of requests) {
		out.push({key: swaggerRequestKey(req.method, req.url), req, folderPath, used: false});
	}
	for (const folder of folders) {
		flattenRequests(folder.folders, folder.requests, out, [...folderPath, folder.name]);
	}
}

function takeExisting(pool: PoolItem[], spec: PortableRequest): PortableRequest | null {
	const key = swaggerRequestKey(spec.method, spec.url);
	const found = pool.find((item) => !item.used && item.key === key);
	if (!found) return null;
	found.used = true;
	return found.req;
}

function findFolder(folders: PortableFolder[], name: string): PortableFolder | undefined {
	return folders.find((f) => f.name === name);
}

function folderAtPath(existing: PortableCollection, folderPath: string[]): PortableFolder | undefined {
	let folders = existing.folders;
	let current: PortableFolder | undefined;
	for (const name of folderPath) {
		current = findFolder(folders, name);
		if (!current) return undefined;
		folders = current.folders;
	}
	return current;
}

function placeAtPath(
	col: PortableCollection,
	existing: PortableCollection,
	folderPath: string[],
	req: PortableRequest
): void {
	if (folderPath.length === 0) {
		col.requests.push(req);
		return;
	}
	let folders = col.folders;
	let current: PortableFolder | undefined;
	const walked: string[] = [];
	for (const name of folderPath) {
		walked.push(name);
		current = findFolder(folders, name);
		if (!current) {
			const fromExisting = folderAtPath(existing, walked);
			current = {
				name,
				headers: fromExisting?.headers ?? [],
				folders: [],
				requests: [],
				native: fromExisting?.native
			};
			folders.push(current);
		}
		folders = current.folders;
	}
	current!.requests.push(req);
}

export type SwaggerOrphanRequest = {
	name: string;
	method: string;
	url: string;
	folderPath: string[];
};

export type MergeSwaggerOptions = {
	keepUnmatchedLocal?: boolean;
};

function consumeIncoming(incoming: PortableCollection, pool: PoolItem[]): void {
	const walk = (folders: PortableFolder[], requests: PortableRequest[]) => {
		for (const spec of requests) takeExisting(pool, spec);
		for (const folder of folders) walk(folder.folders, folder.requests);
	};
	walk(incoming.folders, incoming.requests);
}

export function listUnmatchedLocalRequests(
	existing: PortableCollection,
	incoming: PortableCollection
): SwaggerOrphanRequest[] {
	const pool: PoolItem[] = [];
	flattenRequests(existing.folders, existing.requests, pool);
	consumeIncoming(incoming, pool);
	return pool
		.filter((item) => !item.used)
		.map((item) => ({
			name: item.req.name,
			method: item.req.method,
			url: item.req.url,
			folderPath: item.folderPath
		}));
}

function mergeFolder(existingFolders: PortableFolder[], incoming: PortableFolder, pool: PoolItem[]): PortableFolder {
	const existing = existingFolders.find((f) => f.name === incoming.name);
	return {
		name: incoming.name,
		headers: mergeHeaders(existing?.headers ?? [], incoming.headers),
		native: existing?.native ?? incoming.native,
		folders: incoming.folders.map((child) => mergeFolder(existing?.folders ?? [], child, pool)),
		requests: incoming.requests.map((spec) => {
			const prev = takeExisting(pool, spec);
			return prev ? mergeRequest(prev, spec) : spec;
		})
	};
}

export function mergeSwaggerCollection(
	existing: PortableCollection,
	incoming: PortableCollection,
	opts?: MergeSwaggerOptions
): PortableCollection {
	const pool: PoolItem[] = [];
	flattenRequests(existing.folders, existing.requests, pool);
	const merged: PortableCollection = {
		name: incoming.name || existing.name,
		headers: mergeHeaders(existing.headers, incoming.headers),
		variables: mergeSwaggerVariables(existing.variables, incoming.variables),
		swaggerSourceUrl: incoming.swaggerSourceUrl ?? existing.swaggerSourceUrl,
		swaggerBasicUsername: incoming.swaggerBasicUsername ?? existing.swaggerBasicUsername,
		swaggerBasicPassword: incoming.swaggerBasicPassword ?? existing.swaggerBasicPassword,
		native: existing.native ?? incoming.native,
		folders: incoming.folders.map((folder) => mergeFolder(existing.folders, folder, pool)),
		requests: incoming.requests.map((spec) => {
			const prev = takeExisting(pool, spec);
			return prev ? mergeRequest(prev, spec) : spec;
		})
	};
	if (opts?.keepUnmatchedLocal !== false) {
		for (const item of pool) {
			if (item.used) continue;
			placeAtPath(merged, existing, item.folderPath, item.req);
		}
	}
	return merged;
}
