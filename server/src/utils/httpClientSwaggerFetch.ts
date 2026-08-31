import {parseOpenApiOrSwagger} from "./httpClientCodecOpenapi.js";
import {
	writePortableBundle,
	type HttpZipDecision,
	type PortableBundle,
	type PortableFolder,
	type PortableRequest
} from "./httpClientPortable.js";
import {stopHttpMock} from "./httpClientMock.js";
import {listCollections} from "./httpClientStore.js";
import {httpIoError} from "./httpClientZip.js";
import {requireVaultUnlocked} from "./vaultService.js";

const FETCH_TIMEOUT_MS = 15_000;
const ORIGIN_VAR = "{{baseUrl}}";

function normalizeOrigin(url: string): string {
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

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

async function tryFetchApiDocs(docsUrl: string): Promise<unknown | null> {
	try {
		const res = await fetch(docsUrl, {
			method: "GET",
			headers: {Accept: "application/json"},
			redirect: "manual",
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
		});
		if (res.status < 200 || res.status >= 300) return null;
		let body: unknown;
		try {
			body = await res.json();
		} catch {
			return null;
		}
		return isJsonObject(body) ? body : null;
	} catch (err) {
		const name = (err as {name?: string})?.name;
		if (name === "AbortError" || name === "TimeoutError") throw err;
		return null;
	}
}

export async function fetchSpringBootSwagger(originUrl: string): Promise<unknown> {
	const origin = normalizeOrigin(originUrl);
	try {
		const v3 = await tryFetchApiDocs(`${origin}/v3/api-docs`);
		if (v3) return v3;
		const v2 = await tryFetchApiDocs(`${origin}/v2/api-docs`);
		if (v2) return v2;
	} catch (err) {
		const name = (err as {name?: string})?.name;
		if (name === "AbortError" || name === "TimeoutError") {
			throw httpIoError(400, "拉取文档超时");
		}
		throw err;
	}
	throw httpIoError(400, "无法拉取 Swagger 文档");
}

function rewriteRequestUrl(req: PortableRequest): void {
	const path = req.url;
	req.url = `${ORIGIN_VAR}${path.startsWith("/") ? path : `/${path}`}`;
}

function rewriteFolderUrls(folder: PortableFolder): void {
	for (const req of folder.requests) rewriteRequestUrl(req);
	for (const child of folder.folders) rewriteFolderUrls(child);
}

export function bundleFromSwagger(doc: unknown, origin: string): PortableBundle {
	const col = parseOpenApiOrSwagger(doc, {includeSwaggerHost: false});
	col.variables = [{key: "baseUrl", value: origin, isSecret: false}];
	for (const req of col.requests) rewriteRequestUrl(req);
	for (const folder of col.folders) rewriteFolderUrls(folder);
	return {collections: [col], environments: []};
}

export async function previewFromUrl(url: string): Promise<{
	collections: {name: string; conflict: boolean}[];
	environments: [];
}> {
	const origin = normalizeOrigin(url);
	const doc = await fetchSpringBootSwagger(url);
	const bundle = bundleFromSwagger(doc, origin);
	const collectionNames = new Set(listCollections().map((c) => c.name));
	return {
		collections: bundle.collections.map((c) => ({
			name: c.name,
			conflict: collectionNames.has(c.name)
		})),
		environments: []
	};
}

export async function importFromUrl(url: string, decisions: HttpZipDecision[]): Promise<void> {
	requireVaultUnlocked();
	const origin = normalizeOrigin(url);
	const doc = await fetchSpringBootSwagger(url);
	const bundle = bundleFromSwagger(doc, origin);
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
