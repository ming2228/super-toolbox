import {applyRenameSuffix} from "./dataShareRename.js";
import {httpIoError} from "./httpClientZip.js";
import {mergeSwaggerCollection} from "./httpClientSwaggerMerge.js";
import {
	createCollection,
	createEnvironment,
	createFolder,
	createRequest,
	createRequestCase,
	clearCollectionTree,
	decryptStoredVar,
	getCollection,
	getRequest,
	getRequestCase,
	listCollections,
	listEnvironments,
	listFolders,
	listRequestSummaries,
	putCollectionVar,
	putEnvVar,
	syncEnvVarSchema,
	readCollectionVarRecords,
	readEnvVarRecords,
	setCollectionSwaggerSourceUrl,
	setCollectionSwaggerBasicAuth,
	updateCollection,
	updateFolder,
	updateRequest,
	type HttpAssertion,
	type HttpAuthMode,
	type HttpBodyMode,
	type HttpFolder,
	type HttpFormItem,
	type HttpOp,
	type HttpRequest
} from "./httpClientStore.js";
import {nextSnowflakeId} from "./snowflake.js";
import {getVaultDb, unixNow} from "./vaultDb.js";

export type PortableVar = {key: string; value: string; isSecret: boolean};
export type PortableKv = {key: string; value: string; enabled?: boolean};
export type PortableFormItem = {
	id?: string;
	key: string;
	value: string;
	enabled?: boolean;
	kind: "text" | "file";
};

export type PortableCase = {
	name: string;
	path?: PortableKv[];
	query: PortableKv[];
	headers: PortableKv[];
	formItems?: PortableFormItem[];
	bodyMode: string;
	bodyText: string;
	authMode: string;
	auth: {token?: string; username?: string; password?: string};
	preOps: unknown[];
	postOps: unknown[];
	assertions: unknown[];
	preScript: string;
	postScript: string;
};

export type PortableRequest = {
	name: string;
	method: string;
	url: string;
	path?: PortableKv[];
	query: PortableKv[];
	headers: PortableKv[];
	formItems?: PortableFormItem[];
	bodyMode: string;
	bodyText: string;
	authMode: string;
	auth: PortableCase["auth"];
	description: string;
	bodyParamKeys?: string[];
	native?: {
		id?: string;
		preOps: unknown[];
		postOps: unknown[];
		assertions: unknown[];
		preScript: string;
		postScript: string;
		skipInheritPre: string[];
		skipInheritPost: string[];
		skipInheritHeaders: string[];
		cases: PortableCase[];
	};
};

export type PortableFolder = {
	name: string;
	headers: PortableKv[];
	folders: PortableFolder[];
	requests: PortableRequest[];
	native?: {
		id?: string;
		preOps: unknown[];
		postOps: unknown[];
		skipInheritPre: string[];
		skipInheritPost: string[];
		skipInheritHeaders: string[];
	};
};

export type PortableCollection = {
	name: string;
	headers: PortableKv[];
	variables: PortableVar[];
	folders: PortableFolder[];
	requests: PortableRequest[];
	swaggerSourceUrl?: string | null;
	swaggerBasicUsername?: string | null;
	swaggerBasicPassword?: string | null;
	native?: {
		id?: string;
		preOps: unknown[];
		postOps: unknown[];
		mockEnabled?: boolean;
		mockPort?: number;
	};
};

export type PortableEnvironment = {name: string; variables: PortableVar[]};
export type PortableBundle = {collections: PortableCollection[]; environments: PortableEnvironment[]};

export type HttpZipAction = "create" | "skip" | "overwrite" | "rename";
export type HttpZipDecision = {
	kind: "collection" | "environment";
	name: string;
	action: HttpZipAction;
	suffix?: string;
};

function requireEnvironment(id: string) {
	const env = listEnvironments().find((e) => e.id === id);
	if (!env) throw httpIoError(404, "环境不存在");
	return env;
}

function toPortableFormItems(
	items: {id?: string; key: string; value: string; enabled?: boolean; kind: "text" | "file"}[]
): PortableFormItem[] {
	return items.map((item) => ({
		id: item.id,
		key: item.key,
		value: item.value,
		enabled: item.enabled,
		kind: item.kind
	}));
}

function hydratePortableFormItems(items: PortableFormItem[] | undefined): HttpFormItem[] {
	return (items ?? []).map((item) => ({
		id: item.id && String(item.id).trim() ? String(item.id) : nextSnowflakeId(),
		key: item.key,
		value: item.value,
		enabled: item.enabled,
		kind: item.kind === "file" ? "file" : "text"
	}));
}

function toPortableCase(caseId: string): PortableCase {
	const cse = getRequestCase(caseId);
	return {
		name: cse.name,
		path: cse.path,
		query: cse.query,
		headers: cse.headers,
		formItems: toPortableFormItems(cse.formItems),
		bodyMode: cse.bodyMode,
		bodyText: cse.bodyText,
		authMode: cse.authMode,
		auth: cse.auth,
		preOps: cse.preOps,
		postOps: cse.postOps,
		assertions: cse.assertions,
		preScript: cse.preScript,
		postScript: cse.postScript
	};
}

function toPortableRequest(req: HttpRequest, caseIds: string[]): PortableRequest {
	return {
		name: req.name,
		method: req.method,
		url: req.url,
		path: req.path,
		query: req.query,
		headers: req.headers,
		formItems: toPortableFormItems(req.formItems),
		bodyMode: req.bodyMode,
		bodyText: req.bodyText,
		authMode: req.authMode,
		auth: req.auth,
		description: req.description,
		native: {
			id: req.id,
			preOps: req.preOps,
			postOps: req.postOps,
			assertions: req.assertions,
			preScript: req.preScript,
			postScript: req.postScript,
			skipInheritPre: req.skipInheritPre,
			skipInheritPost: req.skipInheritPost,
			skipInheritHeaders: req.skipInheritHeaders,
			cases: caseIds.map(toPortableCase)
		}
	};
}

function buildPortableTree(
	folders: HttpFolder[],
	requests: HttpRequest[],
	casesByRequest: Map<string, string[]>,
	parentId: string | null
): {folders: PortableFolder[]; requests: PortableRequest[]} {
	const childFolders = folders
		.filter((f) => f.parentId === parentId)
		.slice()
		.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
	return {
		folders: childFolders.map((folder) => ({
			name: folder.name,
			headers: folder.headers,
			...buildPortableTree(folders, requests, casesByRequest, folder.id),
			native: {
				id: folder.id,
				preOps: folder.preOps,
				postOps: folder.postOps,
				skipInheritPre: folder.skipInheritPre,
				skipInheritPost: folder.skipInheritPost,
				skipInheritHeaders: folder.skipInheritHeaders
			}
		})),
		requests: requests
			.filter((r) => r.folderId === parentId)
			.map((req) => toPortableRequest(req, casesByRequest.get(req.id) ?? []))
	};
}

export function collectionToPortable(collectionId: string): PortableCollection {
	const col = getCollection(collectionId);
	const folders = listFolders(collectionId);
	const summaries = listRequestSummaries(collectionId);
	const requests = summaries.map((row) => getRequest(row.id));
	const casesByRequest = new Map<string, string[]>();
	for (const summary of summaries) {
		casesByRequest.set(
			summary.id,
			summary.cases.map((c) => c.id)
		);
	}
	const tree = buildPortableTree(folders, requests, casesByRequest, null);
	return {
		name: col.name,
		headers: col.headers,
		variables: readCollectionVarRecords(collectionId).map((row) => ({
			key: row.key,
			value: decryptStoredVar(row),
			isSecret: row.isSecret
		})),
		folders: tree.folders,
		requests: tree.requests,
		swaggerSourceUrl: col.swaggerSourceUrl,
		swaggerBasicUsername: col.swaggerBasicUsername,
		swaggerBasicPassword: col.swaggerBasicPassword,
		native: {
			id: col.id,
			preOps: col.preOps,
			postOps: col.postOps,
			mockEnabled: col.mockEnabled,
			mockPort: col.mockPort
		}
	};
}

export function environmentToPortable(environmentId: string): PortableEnvironment {
	const env = requireEnvironment(environmentId);
	return {
		name: env.name,
		variables: readEnvVarRecords(environmentId).map((row) => ({
			key: row.key,
			value: decryptStoredVar(row),
			isSecret: row.isSecret
		}))
	};
}

function remapSkipIds(ids: string[] | undefined, idMap: Map<string, string>): string[] {
	return (ids ?? []).map((id) => idMap.get(id) ?? id);
}

function writeCollectionVars(collectionId: string, variables: PortableVar[]): void {
	for (const variable of variables) {
		const key = String(variable.key ?? "").trim();
		if (!key) continue;
		putCollectionVar({
			collectionId,
			key,
			value: String(variable.value ?? ""),
			isSecret: variable.isSecret
		});
	}
}

function writeEnvironmentVars(environmentId: string, variables: PortableVar[]): void {
	getVaultDb().prepare(`DELETE FROM http_env_var WHERE environment_id = ?`).run(environmentId);
	for (const variable of variables) {
		const key = String(variable.key ?? "").trim();
		if (!key) continue;
		putEnvVar({
			environmentId,
			key,
			value: String(variable.value ?? ""),
			isSecret: variable.isSecret
		});
	}
	syncEnvVarSchema();
}

function insertPortableRequest(
	collectionId: string,
	folderId: string | null,
	req: PortableRequest,
	idMap: Map<string, string>
): void {
	const native = req.native;
	const created = createRequest({
		collectionId,
		folderId,
		name: req.name,
		method: req.method,
		url: req.url,
		path: req.path,
		query: req.query,
		headers: req.headers,
		formItems: hydratePortableFormItems(req.formItems),
		bodyMode: req.bodyMode as HttpBodyMode,
		bodyText: req.bodyText,
		authMode: req.authMode as HttpAuthMode,
		auth: req.auth,
		preScript: native?.preScript || "",
		postScript: native?.postScript || "",
		description: req.description,
		preOps: (native?.preOps ?? []) as HttpOp[],
		postOps: (native?.postOps ?? []) as HttpOp[],
		assertions: (native?.assertions ?? []) as HttpAssertion[],
		skipDefaultCase: true
	});
	if (native?.id) idMap.set(native.id, created.id);
	if (native) {
		updateRequest(created.id, {
			skipInheritPre: remapSkipIds(native.skipInheritPre, idMap),
			skipInheritPost: remapSkipIds(native.skipInheritPost, idMap),
			skipInheritHeaders: remapSkipIds(native.skipInheritHeaders, idMap)
		});
		if (native.cases?.length) {
			for (const cse of native.cases) {
				createRequestCase({
					requestId: created.id,
					name: cse.name,
					path: cse.path,
					query: cse.query,
					headers: cse.headers,
					formItems: hydratePortableFormItems(cse.formItems),
					bodyMode: cse.bodyMode as HttpBodyMode,
					bodyText: cse.bodyText,
					authMode: cse.authMode as HttpAuthMode,
					auth: cse.auth,
					preOps: cse.preOps as HttpOp[],
					postOps: cse.postOps as HttpOp[],
					assertions: cse.assertions as HttpAssertion[],
					preScript: cse.preScript,
					postScript: cse.postScript
				});
			}
		}
	}
}

function insertPortableFolder(
	collectionId: string,
	parentId: string | null,
	folder: PortableFolder,
	idMap: Map<string, string>
): void {
	const created = createFolder({collectionId, parentId, name: folder.name});
	if (folder.native?.id) idMap.set(folder.native.id, created.id);
	updateFolder(created.id, {
		headers: folder.headers,
		preOps: (folder.native?.preOps ?? []) as HttpOp[],
		postOps: (folder.native?.postOps ?? []) as HttpOp[],
		skipInheritPre: remapSkipIds(folder.native?.skipInheritPre, idMap),
		skipInheritPost: remapSkipIds(folder.native?.skipInheritPost, idMap),
		skipInheritHeaders: remapSkipIds(folder.native?.skipInheritHeaders, idMap)
	});
	insertPortableChildren(collectionId, created.id, folder.folders, folder.requests, idMap);
}

function insertPortableChildren(
	collectionId: string,
	parentId: string | null,
	folders: PortableFolder[],
	requests: PortableRequest[],
	idMap: Map<string, string>
): void {
	for (const folder of folders) {
		insertPortableFolder(collectionId, parentId, folder, idMap);
	}
	for (const req of requests) {
		insertPortableRequest(collectionId, parentId, req, idMap);
	}
}

function writeCollectionNativeMeta(collectionId: string, col: PortableCollection): void {
	const native = col.native;
	updateCollection(collectionId, {
		headers: col.headers,
		preOps: (native?.preOps ?? []) as HttpOp[],
		postOps: (native?.postOps ?? []) as HttpOp[]
	});
	if (!native) return;
	if (native.mockEnabled === undefined && native.mockPort === undefined) return;
	const existing = getCollection(collectionId);
	const mockEnabled = native.mockEnabled ?? existing.mockEnabled;
	const mockPort = native.mockPort ?? existing.mockPort;
	getVaultDb()
		.prepare(`UPDATE http_collection SET mock_enabled = ?, mock_port = ?, update_at = ? WHERE id = ?`)
		.run(mockEnabled ? 1 : 0, mockPort, unixNow(), collectionId);
}

function persistSwaggerSourceUrl(collectionId: string, col: PortableCollection): void {
	const url = col.swaggerSourceUrl?.trim() ?? "";
	if (url) setCollectionSwaggerSourceUrl(collectionId, url);
	if (col.swaggerBasicUsername != null || col.swaggerBasicPassword != null) {
		setCollectionSwaggerBasicAuth(
			collectionId,
			col.swaggerBasicUsername ?? "",
			col.swaggerBasicPassword ?? ""
		);
	}
}

function insertPortableCollection(col: PortableCollection, writeName: string): void {
	const created = createCollection(writeName);
	const idMap = new Map<string, string>();
	if (col.native?.id) idMap.set(col.native.id, created.id);
	writeCollectionNativeMeta(created.id, col);
	insertPortableChildren(created.id, null, col.folders, col.requests, idMap);
	writeCollectionVars(created.id, col.variables);
	persistSwaggerSourceUrl(created.id, col);
}

export function replaceCollectionTree(collectionId: string, col: PortableCollection): void {
	clearCollectionTree(collectionId);
	insertPortableChildren(collectionId, null, col.folders, col.requests, new Map());
	writeCollectionVars(collectionId, col.variables);
}

function insertPortableEnvironment(env: PortableEnvironment, writeName: string): void {
	const created = createEnvironment(writeName);
	writeEnvironmentVars(created.id, env.variables);
}

function overwriteCollection(col: PortableCollection): void {
	const existing = listCollections().find((c) => c.name === col.name);
	if (!existing) {
		insertPortableCollection(col, col.name);
		return;
	}
	const merged = mergeSwaggerCollection(collectionToPortable(existing.id), col);
	replaceCollectionTree(existing.id, merged);
	persistSwaggerSourceUrl(existing.id, merged);
}

function overwriteEnvironment(env: PortableEnvironment): void {
	const existing = listEnvironments().find((e) => e.name === env.name);
	if (existing) {
		writeEnvironmentVars(existing.id, env.variables);
		return;
	}
	insertPortableEnvironment(env, env.name);
}

function decisionKey(kind: "collection" | "environment", name: string): string {
	return `${kind}\0${name}`;
}

function writeNameFor(name: string, decision: HttpZipDecision): string {
	if (decision.action === "rename") return applyRenameSuffix(name, decision.suffix ?? "");
	return name;
}

export function writePortableBundle(bundle: PortableBundle, decisions: HttpZipDecision[]): void {
	const items: {
		kind: "collection" | "environment";
		name: string;
		collection?: PortableCollection;
		environment?: PortableEnvironment;
	}[] = [
		...bundle.collections.map((c) => ({kind: "collection" as const, name: c.name, collection: c})),
		...bundle.environments.map((e) => ({kind: "environment" as const, name: e.name, environment: e}))
	];
	const itemKeys = new Set<string>();
	for (const item of items) {
		const key = decisionKey(item.kind, item.name);
		if (itemKeys.has(key)) throw httpIoError(400, "导入记录重复");
		itemKeys.add(key);
	}

	const decisionMap = new Map<string, HttpZipDecision>();
	for (const decision of decisions) {
		const key = decisionKey(decision.kind, decision.name);
		if (decisionMap.has(key)) throw httpIoError(400, "导入决策重复");
		decisionMap.set(key, decision);
	}
	if (decisionMap.size !== items.length) {
		throw httpIoError(400, "导入决策不完整或与记录不匹配");
	}
	for (const item of items) {
		if (!decisionMap.has(decisionKey(item.kind, item.name))) {
			throw httpIoError(400, "导入决策不完整或与记录不匹配");
		}
	}

	const localNames = {
		collection: new Set(listCollections().map((c) => c.name)),
		environment: new Set(listEnvironments().map((e) => e.name))
	};
	const claimed = {collection: new Set<string>(), environment: new Set<string>()};

	const resolved: {item: (typeof items)[number]; decision: HttpZipDecision; writeName: string}[] = [];
	for (const item of items) {
		const decision = decisionMap.get(decisionKey(item.kind, item.name))!;
		const conflict = localNames[item.kind].has(item.name);
		if (!conflict) {
			if (decision.action !== "create") throw httpIoError(400, "无冲突项只能创建");
		} else if (
			decision.action !== "skip" &&
			decision.action !== "overwrite" &&
			decision.action !== "rename"
		) {
			throw httpIoError(400, "冲突项只能跳过、覆盖或改名");
		}
		const writeName = writeNameFor(item.name, decision);
		if (decision.action === "create" || decision.action === "rename") {
			if (localNames[item.kind].has(writeName) || claimed[item.kind].has(writeName)) {
				throw httpIoError(400, "改名后的名称已存在");
			}
			claimed[item.kind].add(writeName);
		}
		resolved.push({item, decision, writeName});
	}

	getVaultDb().transaction(() => {
		for (const {item, decision, writeName} of resolved) {
			if (decision.action === "skip") continue;
			if (item.kind === "collection" && item.collection) {
				if (decision.action === "overwrite") overwriteCollection(item.collection);
				else insertPortableCollection(item.collection, writeName);
			} else if (item.kind === "environment" && item.environment) {
				if (decision.action === "overwrite") overwriteEnvironment(item.environment);
				else insertPortableEnvironment(item.environment, writeName);
			}
		}
	})();
}
