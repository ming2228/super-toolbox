import {looksLikeOpenApi, parseOpenApiOrSwagger} from "./httpClientCodecOpenapi.js";
import {
	writePortableBundle,
	replaceCollectionTree,
	collectionToPortable,
	type HttpZipDecision,
	type PortableBundle,
	type PortableFolder,
	type PortableRequest
} from "./httpClientPortable.js";
import {stopHttpMock} from "./httpClientMock.js";
import {getCollection, listCollections} from "./httpClientStore.js";
import {httpIoError} from "./httpClientZip.js";
import {requireVaultUnlocked} from "./vaultService.js";
import {fetchHttpDestination, HttpLoopbackDenied, type HttpNetworkAccess} from "./httpClientNetworkAccess.js";
import {
	listUnmatchedLocalRequests,
	mergeSwaggerCollection,
	type SwaggerOrphanRequest
} from "./httpClientSwaggerMerge.js";

export type {SwaggerOrphanRequest};

const FETCH_TIMEOUT_MS = 15_000;
const ORIGIN_VAR = "{{baseUrl}}";

export function normalizeSwaggerOrigin(url: string): string {
	const trimmed = url.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw httpIoError(400, "请填写 http 或 https 地址");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw httpIoError(400, "请填写 http 或 https 地址");
	}
	return trimmed.replace(/\/$/, "");
}

function normalizeOrigin(url: string): string {
	return normalizeSwaggerOrigin(url);
}

export type SwaggerFetchAuth = {username?: string; password?: string};

export function normalizeSwaggerAuth(auth?: SwaggerFetchAuth | null): {username: string; password: string} | null {
	const username = auth?.username?.trim() ?? "";
	if (!username) return null;
	return {username, password: auth?.password ?? ""};
}

function swaggerAuthHeaders(auth?: SwaggerFetchAuth | null): Record<string, string> {
	const normalized = normalizeSwaggerAuth(auth);
	if (!normalized) return {};
	const token = Buffer.from(`${normalized.username}:${normalized.password}`, "utf8").toString("base64");
	return {Authorization: `Basic ${token}`};
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

type DocsFetch = {kind: "ok"; body: unknown} | {kind: "unauthorized"} | {kind: "miss"};

async function tryFetchApiDocs(docsUrl: string, auth?: SwaggerFetchAuth | null, networkAccess?: HttpNetworkAccess): Promise<DocsFetch> {
	try {
		const res = await fetchHttpDestination(new URL(docsUrl), {
			method: "GET",
			headers: {Accept: "application/json", ...swaggerAuthHeaders(auth)},
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
		}, networkAccess);
		if (res.status === 401) return {kind: "unauthorized"};
		if (res.status < 200 || res.status >= 300) return {kind: "miss"};
		let body: unknown;
		try {
			body = await res.json();
		} catch {
			return {kind: "miss"};
		}
		if (!isJsonObject(body) || !looksLikeOpenApi(body)) return {kind: "miss"};
		return {kind: "ok", body};
	} catch (err) {
		const name = (err as {name?: string})?.name;
		if (err instanceof HttpLoopbackDenied || name === "AbortError" || name === "TimeoutError") throw err;
		return {kind: "miss"};
	}
}

export async function fetchSpringBootSwagger(
	originUrl: string,
	auth?: SwaggerFetchAuth | null,
	networkAccess?: HttpNetworkAccess
): Promise<unknown> {
	const origin = normalizeOrigin(originUrl);
	let unauthorized = false;
	try {
		for (const path of ["/v3/api-docs", "/v2/api-docs"] as const) {
			const result = await tryFetchApiDocs(`${origin}${path}`, auth, networkAccess);
			if (result.kind === "ok") return result.body;
			if (result.kind === "unauthorized") unauthorized = true;
		}
	} catch (err) {
		const name = (err as {name?: string})?.name;
		if (name === "AbortError" || name === "TimeoutError") {
			throw httpIoError(400, "拉取文档超时");
		}
		throw err;
	}
	if (unauthorized) {
		throw httpIoError(400, normalizeSwaggerAuth(auth) ? "账号或密码不正确" : "文档需要账号密码");
	}
	throw httpIoError(400, "无法拉取 Swagger 文档");
}

function originContextPath(origin: string): string {
	try {
		const path = new URL(origin).pathname.replace(/\/$/, "");
		return !path || path === "/" ? "" : path;
	} catch {
		return "";
	}
}

/** Drop the imported address's pathname when the spec path already starts with it. */
function stripMatchingContextPath(path: string, contextPath: string): string {
	const p = path.startsWith("/") ? path : `/${path}`;
	if (!contextPath) return p;
	if (p === contextPath) return "/";
	if (p.startsWith(`${contextPath}/`)) {
		const rest = p.slice(contextPath.length);
		return rest.startsWith("/") ? rest : `/${rest}`;
	}
	return p;
}

function rewriteRequestUrl(req: PortableRequest, origin: string): void {
	const path = stripMatchingContextPath(req.url.split("?")[0] ?? req.url, originContextPath(origin));
	req.url = `${ORIGIN_VAR}${path.startsWith("/") ? path : `/${path}`}`;
}

function rewriteFolderUrls(folder: PortableFolder, origin: string): void {
	for (const req of folder.requests) rewriteRequestUrl(req, origin);
	for (const child of folder.folders) rewriteFolderUrls(child, origin);
}

export function bundleFromSwagger(doc: unknown, origin: string, auth?: SwaggerFetchAuth | null): PortableBundle {
	const col = parseOpenApiOrSwagger(doc, {
		includeSwaggerHost: false,
		publicContextPath: originContextPath(origin)
	});
	col.variables = [{key: "baseUrl", value: origin, isSecret: false}];
	col.swaggerSourceUrl = origin;
	const normalized = normalizeSwaggerAuth(auth);
	if (normalized) {
		col.swaggerBasicUsername = normalized.username;
		col.swaggerBasicPassword = normalized.password;
	}
	for (const req of col.requests) rewriteRequestUrl(req, origin);
	for (const folder of col.folders) rewriteFolderUrls(folder, origin);
	return {collections: [col], environments: []};
}

export async function previewFromUrl(
	url: string,
	auth?: SwaggerFetchAuth | null,
	networkAccess?: HttpNetworkAccess
): Promise<{
	collections: {name: string; conflict: boolean}[];
	environments: [];
}> {
	const origin = normalizeOrigin(url);
	const doc = await fetchSpringBootSwagger(url, auth, networkAccess);
	const bundle = bundleFromSwagger(doc, origin, auth);
	const collectionNames = new Set(listCollections().map((c) => c.name));
	return {
		collections: bundle.collections.map((c) => ({
			name: c.name,
			conflict: collectionNames.has(c.name)
		})),
		environments: []
	};
}

export async function importFromUrl(
	url: string,
	decisions: HttpZipDecision[],
	auth?: SwaggerFetchAuth | null,
	networkAccess?: HttpNetworkAccess
): Promise<void> {
	requireVaultUnlocked();
	const origin = normalizeOrigin(url);
	const doc = await fetchSpringBootSwagger(url, auth, networkAccess);
	const bundle = bundleFromSwagger(doc, origin, auth);
	const overwriteNames = new Set(
		decisions
			.filter((d) => d.kind === "collection" && d.action === "overwrite")
			.map((d) => d.name)
	);
	for (const col of listCollections()) {
		if (overwriteNames.has(col.name)) await stopHttpMock(col.id);
	}
	writePortableBundle(bundle, decisions);
}

export async function refreshFromUrl(collectionId: string, networkAccess?: HttpNetworkAccess): Promise<void> {
	const {existing, incoming} = await loadSwaggerTrees(collectionId, networkAccess);
	replaceCollectionTree(collectionId, mergeSwaggerCollection(existing, incoming));
}

export async function previewSwaggerPrune(collectionId: string, networkAccess?: HttpNetworkAccess): Promise<SwaggerOrphanRequest[]> {
	const {existing, incoming} = await loadSwaggerTrees(collectionId, networkAccess);
	return listUnmatchedLocalRequests(existing, incoming);
}

export async function pruneSwaggerOrphans(collectionId: string, networkAccess?: HttpNetworkAccess): Promise<{deleted: number}> {
	const {existing, incoming} = await loadSwaggerTrees(collectionId, networkAccess);
	const unmatched = listUnmatchedLocalRequests(existing, incoming);
	replaceCollectionTree(
		collectionId,
		mergeSwaggerCollection(existing, incoming, {keepUnmatchedLocal: false})
	);
	return {deleted: unmatched.length};
}

async function loadSwaggerTrees(collectionId: string, networkAccess?: HttpNetworkAccess): Promise<{
	existing: ReturnType<typeof collectionToPortable>;
	incoming: NonNullable<ReturnType<typeof bundleFromSwagger>["collections"][0]>;
}> {
	requireVaultUnlocked();
	const col = getCollection(collectionId);
	const url = col.swaggerSourceUrl?.trim() ?? "";
	if (!url) throw httpIoError(400, "该合集不是 Spring Boot Swagger 导入");
	const origin = normalizeOrigin(url);
	const auth = normalizeSwaggerAuth({
		username: col.swaggerBasicUsername ?? "",
		password: col.swaggerBasicPassword ?? ""
	});
	const doc = await fetchSpringBootSwagger(url, auth, networkAccess);
	const bundle = bundleFromSwagger(doc, origin, auth);
	const portable = bundle.collections[0];
	if (!portable) throw httpIoError(400, "文档中没有可用的接口");
	return {existing: collectionToPortable(collectionId), incoming: portable};
}
