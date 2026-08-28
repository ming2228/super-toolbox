import {
	BlobReader,
	BlobWriter,
	TextReader,
	TextWriter,
	ZipReader,
	ZipWriter,
	configure
} from "@zip.js/zip.js";
import {stopHttpMock} from "./httpClientMock.js";
import {applyRenameSuffix} from "./dataShareRename.js";
import {
	createCollection,
	createEnvironment,
	createFolder,
	createRequest,
	decryptStoredVar,
	deleteCollectionData,
	getRequest,
	listCollections,
	listEnvironments,
	listFolders,
	putCollectionVar,
	putEnvVar,
	readCollectionVarRecords,
	readEnvVarRecords,
	updateCollection,
	updateFolder,
	updateRequest,
	type HttpAuth,
	type HttpAuthMode,
	type HttpBodyMode,
	type HttpFolder,
	type HttpFolderPatch,
	type HttpKvItem,
	type HttpRequest,
	type HttpRequestPatch
} from "./httpClientStore.js";
import {getVaultDb} from "./vaultDb.js";
import {requireVaultUnlocked} from "./vaultService.js";

configure({useWebWorkers: false});

const PASSWORD_MIN = 6;
const POSTMAN_COLLECTION_SCHEMA =
	"https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const COLLECTION_SUFFIX = ".postman_collection.json";
const ENVIRONMENT_SUFFIX = ".postman_environment.json";

export type HttpZipAction = "create" | "skip" | "overwrite" | "rename";

export type HttpZipDecision = {
	kind: "collection" | "environment";
	name: string;
	action: HttpZipAction;
	suffix?: string;
};

export type HttpZipPreviewItem = {name: string; conflict: boolean};

type PostmanKv = {key?: string; value?: string; disabled?: boolean; type?: string};
type PostmanUrl = string | {raw?: string; query?: PostmanKv[]};
type PostmanAuth = {
	type?: string;
	bearer?: PostmanKv[];
	basic?: PostmanKv[];
};
type PostmanBody = {
	mode?: string;
	raw?: string;
	urlencoded?: PostmanKv[];
	formdata?: PostmanKv[];
	options?: {raw?: {language?: string}};
};
type PostmanEvent = {listen?: string; script?: {exec?: string | string[]; type?: string}};
type PostmanItem = {
	name?: string;
	item?: PostmanItem[];
	request?: {
		method?: string;
		url?: PostmanUrl;
		header?: PostmanKv[];
		body?: PostmanBody;
		auth?: PostmanAuth;
		description?: string;
	};
	event?: PostmanEvent[];
	/** Custom: source entity id for remapping skip lists on re-import. */
	id?: string;
	header?: PostmanKv[];
	skipInheritPre?: string[];
	skipInheritPost?: string[];
	skipInheritHeaders?: string[];
	inheritPre?: boolean;
	inheritPost?: boolean;
};
type PostmanCollection = {
	info?: {name?: string; schema?: string};
	item?: PostmanItem[];
	variable?: PostmanKv[];
	/** Custom: source collection id for remapping skip lists on re-import. */
	id?: string;
	header?: PostmanKv[];
};
type PostmanEnvironment = {
	name?: string;
	values?: PostmanKv[];
};

type ParsedCollection = {
	name: string;
	item: PostmanItem[];
	variable: PostmanKv[];
	id?: string;
	header?: PostmanKv[];
};
type ParsedEnvironment = {name: string; values: PostmanKv[]};
type ParsedZip = {collections: ParsedCollection[]; environments: ParsedEnvironment[]};

const ZIP_OPTS = {password: "", encryptionStrength: 3 as const, useWebWorkers: false};

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function assertPassword(password: string): void {
	if (typeof password !== "string" || password.length < PASSWORD_MIN) {
		throw httpError(400, "密码长度不能少于 6 位");
	}
}

function zipOptions(password: string) {
	return {...ZIP_OPTS, password};
}

function safeFilePart(name: string): string {
	return name.replace(/[\\/:*?"<>|]/g, "_");
}

function collectionFileName(name: string): string {
	return `collection-${safeFilePart(name)}${COLLECTION_SUFFIX}`;
}

function environmentFileName(name: string): string {
	return `environment-${safeFilePart(name)}${ENVIRONMENT_SUFFIX}`;
}

function scriptExec(text: string): string[] {
	return text.split("\n");
}

function scriptText(exec: unknown): string {
	if (Array.isArray(exec)) return exec.map(String).join("\n");
	if (typeof exec === "string") return exec;
	return "";
}

function kvToPostman(items: HttpKvItem[]): PostmanKv[] {
	return items.map((h) => ({
		key: h.key,
		value: h.value,
		disabled: h.enabled === false
	}));
}

function postmanToKv(items: PostmanKv[] | undefined): HttpKvItem[] {
	return (items ?? []).map((h) => ({
		key: String(h.key ?? ""),
		value: String(h.value ?? ""),
		enabled: h.disabled !== true
	}));
}

function authKey(list: PostmanKv[] | undefined, key: string): string {
	const found = (list ?? []).find((x) => x.key === key);
	if (found) return String(found.value ?? "");
	return String(list?.[0]?.value ?? "");
}

function serializeUrlEncoded(items: PostmanKv[] | undefined): string {
	const params = new URLSearchParams();
	for (const item of items ?? []) {
		params.append(String(item.key ?? ""), String(item.value ?? ""));
	}
	return params.toString();
}

function parseUrlEncoded(text: string): PostmanKv[] {
	if (!text) return [];
	const params = new URLSearchParams(text);
	const out: PostmanKv[] = [];
	for (const [key, value] of params.entries()) {
		out.push({key, value});
	}
	return out;
}

function requestToPostman(req: HttpRequest): PostmanItem {
	const url: PostmanUrl = {
		raw: req.url,
		query: kvToPostman(req.query)
	};
	let body: PostmanBody | undefined;
	if (req.bodyMode === "json") {
		body = {mode: "raw", raw: req.bodyText, options: {raw: {language: "json"}}};
	} else if (req.bodyMode === "raw") {
		body = {mode: "raw", raw: req.bodyText};
	} else if (req.bodyMode === "urlencoded") {
		body = {mode: "urlencoded", urlencoded: parseUrlEncoded(req.bodyText)};
	} else if (req.bodyMode === "multipart") {
		body = {mode: "formdata", formdata: []};
	}
	let auth: PostmanAuth | undefined;
	if (req.authMode === "bearer") {
		auth = {
			type: "bearer",
			bearer: [{key: "token", value: req.auth.token ?? "", type: "string"}]
		};
	} else if (req.authMode === "basic") {
		auth = {
			type: "basic",
			basic: [
				{key: "username", value: req.auth.username ?? ""},
				{key: "password", value: req.auth.password ?? ""}
			]
		};
	}
	const event: PostmanEvent[] = [];
	if (req.preScript) {
		event.push({
			listen: "prerequest",
			script: {type: "text/javascript", exec: scriptExec(req.preScript)}
		});
	}
	if (req.postScript) {
		event.push({
			listen: "test",
			script: {type: "text/javascript", exec: scriptExec(req.postScript)}
		});
	}
	return {
		name: req.name,
		id: req.id,
		request: {
			method: req.method,
			url,
			header: kvToPostman(req.headers),
			...(body ? {body} : {}),
			...(auth ? {auth} : {}),
			...(req.description ? {description: req.description} : {})
		},
		skipInheritPre: req.skipInheritPre,
		skipInheritPost: req.skipInheritPost,
		skipInheritHeaders: req.skipInheritHeaders,
		...(event.length ? {event} : {})
	};
}

function listCollectionRequests(collectionId: string): HttpRequest[] {
	const rows = getVaultDb()
		.prepare(`SELECT id FROM http_request WHERE collection_id = ? ORDER BY id`)
		.all(collectionId) as {id: string}[];
	return rows.map((row) => getRequest(row.id));
}

function buildCollectionItems(
	folders: HttpFolder[],
	requests: HttpRequest[],
	parentId: string | null
): PostmanItem[] {
	const items: PostmanItem[] = [];
	const childFolders = folders
		.filter((f) => f.parentId === parentId)
		.slice()
		.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
	for (const folder of childFolders) {
		items.push({
			name: folder.name,
			id: folder.id,
			header: kvToPostman(folder.headers),
			skipInheritPre: folder.skipInheritPre,
			skipInheritPost: folder.skipInheritPost,
			skipInheritHeaders: folder.skipInheritHeaders,
			item: buildCollectionItems(folders, requests, folder.id)
		});
	}
	for (const req of requests.filter((r) => r.folderId === parentId)) {
		items.push(requestToPostman(req));
	}
	return items;
}

function collectionToPostman(collectionId: string, name: string): PostmanCollection {
	const col = requireCollection(collectionId);
	const folders = listFolders(collectionId);
	const requests = listCollectionRequests(collectionId);
	const variables = readCollectionVarRecords(collectionId).map((row) => ({
		key: row.key,
		value: decryptStoredVar(row),
		type: "default"
	}));
	return {
		info: {name, schema: POSTMAN_COLLECTION_SCHEMA},
		id: collectionId,
		header: kvToPostman(col.headers),
		item: buildCollectionItems(folders, requests, null),
		variable: variables
	};
}

function environmentToPostman(environmentId: string, name: string): PostmanEnvironment {
	return {
		name,
		values: readEnvVarRecords(environmentId).map((row) => ({
			key: row.key,
			value: decryptStoredVar(row),
			enabled: true,
			type: "default"
		}))
	};
}

function requireCollection(id: string) {
	const col = listCollections().find((c) => c.id === id);
	if (!col) throw httpError(404, "集合不存在");
	return col;
}

function requireEnvironment(id: string) {
	const env = listEnvironments().find((e) => e.id === id);
	if (!env) throw httpError(404, "环境不存在");
	return env;
}

async function writeEncryptedZip(files: {name: string; text: string}[], password: string): Promise<Uint8Array> {
	const blobWriter = new BlobWriter("application/zip");
	const zipWriter = new ZipWriter(blobWriter, zipOptions(password));
	try {
		for (const file of files) {
			await zipWriter.add(file.name, new TextReader(file.text), zipOptions(password));
		}
		await zipWriter.close();
	} catch (err) {
		try {
			await zipWriter.close();
		} catch {
			/* ignore */
		}
		throw err;
	}
	const blob = await blobWriter.getData();
	return new Uint8Array(await blob.arrayBuffer());
}

async function readEncryptedZip(
	bytes: Uint8Array,
	password: string
): Promise<{filename: string; text: string}[]> {
	let reader: ZipReader<Blob> | undefined;
	try {
		reader = new ZipReader(new BlobReader(new Blob([bytes])), zipOptions(password));
		const entries = await reader.getEntries();
		const files: {filename: string; text: string}[] = [];
		for (const entry of entries) {
			if (entry.directory) continue;
			const text = await entry.getData(new TextWriter(), zipOptions(password));
			files.push({filename: entry.filename, text});
		}
		return files;
	} catch (err) {
		if ((err as {statusCode?: number}).statusCode) throw err;
		throw httpError(400, "密码不正确或解压失败");
	} finally {
		if (reader) {
			try {
				await reader.close();
			} catch {
				/* ignore */
			}
		}
	}
}

function parseJsonFile(text: string, label: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw httpError(400, `${label} 文件损坏`);
	}
}

function parseZipPayload(files: {filename: string; text: string}[]): ParsedZip {
	const collections: ParsedCollection[] = [];
	const environments: ParsedEnvironment[] = [];
	for (const file of files) {
		const base = file.filename.replace(/^.*[/\\]/, "");
		if (base.endsWith(COLLECTION_SUFFIX) || base.startsWith("collection-")) {
			const json = parseJsonFile(file.text, "collection") as PostmanCollection;
			const name = String(json.info?.name ?? "").trim();
			if (!name) throw httpError(400, "集合名称不能为空");
			collections.push({
				name,
				item: Array.isArray(json.item) ? json.item : [],
				variable: Array.isArray(json.variable) ? json.variable : [],
				id: typeof json.id === "string" ? json.id : undefined,
				header: Array.isArray(json.header) ? json.header : undefined
			});
			continue;
		}
		if (base.endsWith(ENVIRONMENT_SUFFIX) || base.startsWith("environment-")) {
			const json = parseJsonFile(file.text, "environment") as PostmanEnvironment;
			const name = String(json.name ?? "").trim();
			if (!name) throw httpError(400, "环境名称不能为空");
			environments.push({
				name,
				values: Array.isArray(json.values) ? json.values : []
			});
		}
	}
	return {collections, environments};
}

async function openZip(bytes: Uint8Array, password: string): Promise<ParsedZip> {
	assertPassword(password);
	const files = await readEncryptedZip(bytes, password);
	return parseZipPayload(files);
}

function parseUrl(url: PostmanUrl | undefined): {raw: string; query: HttpKvItem[]} {
	if (typeof url === "string") return {raw: url, query: []};
	if (url && typeof url === "object") {
		return {raw: String(url.raw ?? ""), query: postmanToKv(url.query)};
	}
	return {raw: "", query: []};
}

function parseAuth(auth: PostmanAuth | undefined): {authMode: HttpAuthMode; auth: HttpAuth} {
	const type = auth?.type ?? "noauth";
	if (type === "bearer") {
		return {authMode: "bearer", auth: {token: authKey(auth?.bearer, "token")}};
	}
	if (type === "basic") {
		return {
			authMode: "basic",
			auth: {
				username: authKey(auth?.basic, "username"),
				password: authKey(auth?.basic, "password")
			}
		};
	}
	return {authMode: "none", auth: {}};
}

function parseBody(body: PostmanBody | undefined): {bodyMode: HttpBodyMode; bodyText: string} {
	if (!body?.mode || body.mode === "none") return {bodyMode: "none", bodyText: ""};
	if (body.mode === "raw") {
		const lang = body.options?.raw?.language;
		return {
			bodyMode: lang === "json" ? "json" : "raw",
			bodyText: String(body.raw ?? "")
		};
	}
	if (body.mode === "urlencoded") {
		return {bodyMode: "urlencoded", bodyText: serializeUrlEncoded(body.urlencoded)};
	}
	if (body.mode === "formdata") return {bodyMode: "multipart", bodyText: ""};
	return {bodyMode: "raw", bodyText: String(body.raw ?? "")};
}

function eventScript(events: PostmanEvent[] | undefined, listen: string): string {
	const found = (events ?? []).find((e) => e.listen === listen);
	return scriptText(found?.script?.exec);
}

function remapSkipIds(ids: string[] | undefined, idMap: Map<string, string>): string[] {
	return (ids ?? []).map((id) => idMap.get(id) ?? id);
}

function readSkipArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.map((x) => String(x));
}

/** Apply folder/request header + skip fields; expand legacy inheritPre/Post when skip absent. */
function inheritPatchFromItem(
	item: PostmanItem,
	ancestorIds: string[],
	idMap: Map<string, string>,
	opts: {includeHeader: boolean}
): HttpFolderPatch & HttpRequestPatch {
	const patch: HttpFolderPatch & HttpRequestPatch = {};
	if (opts.includeHeader && item.header) patch.headers = postmanToKv(item.header);

	const skipPre = readSkipArray(item.skipInheritPre);
	if (skipPre !== undefined) {
		patch.skipInheritPre = remapSkipIds(skipPre, idMap);
	} else if (item.inheritPre === false) {
		patch.skipInheritPre = [...ancestorIds];
	}

	const skipPost = readSkipArray(item.skipInheritPost);
	if (skipPost !== undefined) {
		patch.skipInheritPost = remapSkipIds(skipPost, idMap);
	} else if (item.inheritPost === false) {
		patch.skipInheritPost = [...ancestorIds];
	}

	const skipHeaders = readSkipArray(item.skipInheritHeaders);
	if (skipHeaders !== undefined) {
		patch.skipInheritHeaders = remapSkipIds(skipHeaders, idMap);
	}

	return patch;
}

function hasInheritPatch(patch: HttpFolderPatch & HttpRequestPatch): boolean {
	return (
		patch.headers !== undefined ||
		patch.skipInheritPre !== undefined ||
		patch.skipInheritPost !== undefined ||
		patch.skipInheritHeaders !== undefined
	);
}

function insertPostmanItems(
	collectionId: string,
	items: PostmanItem[],
	parentId: string | null,
	idMap: Map<string, string>,
	ancestorIds: string[]
): void {
	for (const item of items) {
		const name = String(item.name ?? "").trim() || "untitled";
		if (item.request) {
			const url = parseUrl(item.request.url);
			const auth = parseAuth(item.request.auth);
			const body = parseBody(item.request.body);
			const req = createRequest({
				collectionId,
				folderId: parentId,
				name,
				method: item.request.method ?? "GET",
				url: url.raw,
				query: url.query,
				headers: postmanToKv(item.request.header),
				bodyMode: body.bodyMode,
				bodyText: body.bodyText,
				authMode: auth.authMode,
				auth: auth.auth,
				preScript: eventScript(item.event, "prerequest"),
				postScript: eventScript(item.event, "test"),
				description: item.request.description ?? ""
			});
			if (typeof item.id === "string") idMap.set(item.id, req.id);
			const patch = inheritPatchFromItem(item, ancestorIds, idMap, {includeHeader: false});
			if (hasInheritPatch(patch)) updateRequest(req.id, patch);
			continue;
		}
		if (Array.isArray(item.item)) {
			const folder = createFolder({collectionId, parentId, name});
			if (typeof item.id === "string") idMap.set(item.id, folder.id);
			const patch = inheritPatchFromItem(item, ancestorIds, idMap, {includeHeader: true});
			if (hasInheritPatch(patch)) updateFolder(folder.id, patch);
			insertPostmanItems(collectionId, item.item, folder.id, idMap, [...ancestorIds, folder.id]);
		}
	}
}

function insertCollection(parsed: ParsedCollection, writeName: string): void {
	const col = createCollection(writeName);
	const idMap = new Map<string, string>();
	if (parsed.id) idMap.set(parsed.id, col.id);
	if (parsed.header) {
		updateCollection(col.id, {headers: postmanToKv(parsed.header)});
	}
	insertPostmanItems(col.id, parsed.item, null, idMap, [col.id]);
	for (const variable of parsed.variable) {
		const key = String(variable.key ?? "").trim();
		if (!key) continue;
		putCollectionVar({
			collectionId: col.id,
			key,
			value: String(variable.value ?? ""),
			isSecret: true
		});
	}
}

function insertEnvironmentVars(environmentId: string, values: PostmanKv[]): void {
	getVaultDb().prepare(`DELETE FROM http_env_var WHERE environment_id = ?`).run(environmentId);
	for (const variable of values) {
		const key = String(variable.key ?? "").trim();
		if (!key) continue;
		putEnvVar({
			environmentId,
			key,
			value: String(variable.value ?? ""),
			isSecret: true
		});
	}
}

function insertEnvironment(parsed: ParsedEnvironment, writeName: string): void {
	const env = createEnvironment(writeName);
	insertEnvironmentVars(env.id, parsed.values);
}

function overwriteCollection(parsed: ParsedCollection): void {
	const existing = listCollections().find((c) => c.name === parsed.name);
	if (existing) deleteCollectionData(existing.id);
	insertCollection(parsed, parsed.name);
}

function overwriteEnvironment(parsed: ParsedEnvironment): void {
	const existing = listEnvironments().find((e) => e.name === parsed.name);
	if (existing) {
		insertEnvironmentVars(existing.id, parsed.values);
		return;
	}
	insertEnvironment(parsed, parsed.name);
}

function decisionKey(kind: "collection" | "environment", name: string): string {
	return `${kind}\0${name}`;
}

function writeNameFor(name: string, decision: HttpZipDecision): string {
	if (decision.action === "rename") return applyRenameSuffix(name, decision.suffix ?? "");
	return name;
}

function importParsed(parsed: ParsedZip, decisions: HttpZipDecision[]): void {
	const items: {kind: "collection" | "environment"; name: string; collection?: ParsedCollection; environment?: ParsedEnvironment}[] =
		[
			...parsed.collections.map((c) => ({kind: "collection" as const, name: c.name, collection: c})),
			...parsed.environments.map((e) => ({kind: "environment" as const, name: e.name, environment: e}))
		];
	const itemKeys = new Set<string>();
	for (const item of items) {
		const key = decisionKey(item.kind, item.name);
		if (itemKeys.has(key)) throw httpError(400, "导入记录重复");
		itemKeys.add(key);
	}

	const decisionMap = new Map<string, HttpZipDecision>();
	for (const decision of decisions) {
		const key = decisionKey(decision.kind, decision.name);
		if (decisionMap.has(key)) throw httpError(400, "导入决策重复");
		decisionMap.set(key, decision);
	}
	if (decisionMap.size !== items.length) {
		throw httpError(400, "导入决策不完整或与记录不匹配");
	}
	for (const item of items) {
		if (!decisionMap.has(decisionKey(item.kind, item.name))) {
			throw httpError(400, "导入决策不完整或与记录不匹配");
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
			if (decision.action !== "create") throw httpError(400, "无冲突项只能创建");
		} else if (
			decision.action !== "skip" &&
			decision.action !== "overwrite" &&
			decision.action !== "rename"
		) {
			throw httpError(400, "冲突项只能跳过、覆盖或改名");
		}
		const writeName = writeNameFor(item.name, decision);
		if (decision.action === "create" || decision.action === "rename") {
			if (localNames[item.kind].has(writeName) || claimed[item.kind].has(writeName)) {
				throw httpError(400, "改名后的名称已存在");
			}
			claimed[item.kind].add(writeName);
		}
		resolved.push({item, decision, writeName});
	}

	for (const {item, decision, writeName} of resolved) {
		if (decision.action === "skip") continue;
		if (item.kind === "collection" && item.collection) {
			if (decision.action === "overwrite") overwriteCollection(item.collection);
			else insertCollection(item.collection, writeName);
		} else if (item.kind === "environment" && item.environment) {
			if (decision.action === "overwrite") overwriteEnvironment(item.environment);
			else insertEnvironment(item.environment, writeName);
		}
	}
}

export async function exportHttpClientZip(opts: {
	collectionIds: string[];
	environmentIds: string[];
	password: string;
}): Promise<Uint8Array> {
	assertPassword(opts.password);
	requireVaultUnlocked();
	const files: {name: string; text: string}[] = [];
	const seenCollections = new Set<string>();
	for (const id of opts.collectionIds) {
		if (seenCollections.has(id)) continue;
		seenCollections.add(id);
		const col = requireCollection(id);
		files.push({
			name: collectionFileName(col.name),
			text: JSON.stringify(collectionToPostman(col.id, col.name), null, 2)
		});
	}
	const seenEnvs = new Set<string>();
	for (const id of opts.environmentIds) {
		if (seenEnvs.has(id)) continue;
		seenEnvs.add(id);
		const env = requireEnvironment(id);
		files.push({
			name: environmentFileName(env.name),
			text: JSON.stringify(environmentToPostman(env.id, env.name), null, 2)
		});
	}
	return writeEncryptedZip(files, opts.password);
}

export async function previewHttpClientZip(
	bytes: Uint8Array,
	password: string
): Promise<{collections: HttpZipPreviewItem[]; environments: HttpZipPreviewItem[]}> {
	const parsed = await openZip(bytes, password);
	const collectionNames = new Set(listCollections().map((c) => c.name));
	const environmentNames = new Set(listEnvironments().map((e) => e.name));
	return {
		collections: parsed.collections.map((c) => ({
			name: c.name,
			conflict: collectionNames.has(c.name)
		})),
		environments: parsed.environments.map((e) => ({
			name: e.name,
			conflict: environmentNames.has(e.name)
		}))
	};
}

export async function importHttpClientZip(
	bytes: Uint8Array,
	password: string,
	decisions: HttpZipDecision[]
): Promise<void> {
	requireVaultUnlocked();
	const parsed = await openZip(bytes, password);
	const overwriteNames = new Set(
		decisions
			.filter((d) => d.kind === "collection" && d.action === "overwrite")
			.map((d) => d.name)
	);
	for (const col of listCollections()) {
		if (overwriteNames.has(col.name)) await stopHttpMock(col.id);
	}
	getVaultDb().transaction(() => {
		importParsed(parsed, decisions);
	})();
}
