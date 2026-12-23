import {parse as yamlParse} from "yaml";
import {httpIoError} from "../../storage/native.js";
import type {
	PortableBundle,
	PortableCollection,
	PortableFolder,
	PortableFormItem,
	PortableKv,
	PortableRequest
} from "./httpClientPortable.js";

type OasParameter = {
	name?: string;
	in?: string;
	required?: boolean;
	schema?: {type?: string; default?: unknown};
	example?: unknown;
	enabled?: boolean;
};

type OasMedia = {
	schema?: {
		example?: unknown;
		default?: unknown;
		properties?: Record<string, unknown>;
		type?: string;
	};
	example?: unknown;
	examples?: Record<string, {value?: unknown}>;
};

type OasRequestBody = {
	content?: Record<string, OasMedia>;
};

type OasOperation = {
	summary?: string;
	operationId?: string;
	tags?: string[];
	"x-apifox-folder"?: string;
	parameters?: OasParameter[];
	requestBody?: OasRequestBody;
	security?: Record<string, string[]>[];
	responses?: Record<string, unknown>;
};

export type OpenApiFolderExt = "tag" | "x-apifox-folder";

type OasPathItem = Record<string, OasOperation | OasParameter[] | undefined> & {
	parameters?: OasParameter[];
};

type OasSecurityScheme = {
	type?: string;
	scheme?: string;
	name?: string;
	in?: string;
	flows?: unknown;
};

type OasDoc = {
	openapi?: string;
	swagger?: string;
	info?: {title?: string; version?: string};
	host?: string;
	basePath?: string;
	schemes?: string[];
	consumes?: string[];
	produces?: string[];
	paths?: Record<string, OasPathItem>;
	components?: {securitySchemes?: Record<string, OasSecurityScheme>};
	securityDefinitions?: Record<string, OasSecurityScheme & {type?: string}>;
	security?: Record<string, string[]>[];
};

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);

function safeFilePart(name: string): string {
	return name.replace(/[\\/:*?"<>|]/g, "_");
}

export function urlToPath(url: string): string {
	try {
		if (/^https?:\/\//i.test(url)) return new URL(url).pathname || "/";
	} catch {
		/* ignore */
	}
	const noQuery = url.split("?")[0] ?? url;
	const path = noQuery.startsWith("/")
		? noQuery
		: `/${noQuery.replace(/^\{\{[^}]+\}\}/, "")}`.replace(/\/{2,}/g, "/");
	return path || "/";
}

function queryFromUrl(url: string): PortableKv[] {
	try {
		if (/^https?:\/\//i.test(url)) {
			const u = new URL(url);
			const out: PortableKv[] = [];
			for (const [key, value] of u.searchParams.entries()) {
				out.push({key, value, enabled: true});
			}
			return out;
		}
	} catch {
		/* ignore */
	}
	const qIndex = url.indexOf("?");
	if (qIndex < 0) return [];
	const params = new URLSearchParams(url.slice(qIndex + 1));
	const out: PortableKv[] = [];
	for (const [key, value] of params.entries()) {
		out.push({key, value, enabled: true});
	}
	return out;
}

function mergeQuery(a: PortableKv[], b: PortableKv[]): PortableKv[] {
	const seen = new Set(a.map((x) => x.key));
	const out = [...a];
	for (const item of b) {
		if (!seen.has(item.key)) {
			out.push(item);
			seen.add(item.key);
		}
	}
	return out;
}

function paramExample(p: OasParameter & {default?: unknown}): string {
	if (p.example !== undefined) return String(p.example);
	if (p.schema?.default !== undefined) return String(p.schema.default);
	if (p.default !== undefined) return String(p.default);
	return "";
}

function requestBodyExample(body: OasRequestBody | undefined): string {
	const json = body?.content?.["application/json"];
	if (!json) {
		const first = body?.content ? Object.values(body.content)[0] : undefined;
		if (!first) return "{}";
		return extractExample(first);
	}
	return extractExample(json);
}

function extractExample(media: OasMedia): string {
	if (media.example !== undefined) {
		return typeof media.example === "string" ? media.example : JSON.stringify(media.example, null, 2);
	}
	if (media.schema?.example !== undefined) {
		const ex = media.schema.example;
		return typeof ex === "string" ? ex : JSON.stringify(ex, null, 2);
	}
	const named = media.examples ? Object.values(media.examples)[0]?.value : undefined;
	if (named !== undefined) {
		return typeof named === "string" ? named : JSON.stringify(named, null, 2);
	}
	return "{}";
}

function bodyParamKeys(body: OasRequestBody | undefined): string[] | undefined {
	if (!body?.content) return undefined;
	const json = body.content["application/json"];
	const media = json ?? Object.values(body.content)[0];
	const properties = media?.schema?.properties;
	if (properties && typeof properties === "object") return Object.keys(properties);
	if (!media) return [];
	try {
		const example = JSON.parse(extractExample(media)) as unknown;
		if (example != null && typeof example === "object" && !Array.isArray(example)) {
			return Object.keys(example as Record<string, unknown>);
		}
	} catch {
		/* ignore */
	}
	return [];
}

function resolveAuth(
	opSecurity: Record<string, string[]>[] | undefined,
	docSecurity: Record<string, string[]>[] | undefined,
	schemes: Record<string, OasSecurityScheme>
): {authMode: string; auth: PortableRequest["auth"]} {
	const security = opSecurity ?? docSecurity ?? [];
	for (const req of security) {
		for (const name of Object.keys(req)) {
			const scheme = schemes[name];
			if (!scheme) continue;
			if (scheme.type === "http" && String(scheme.scheme ?? "").toLowerCase() === "bearer") {
				return {authMode: "bearer", auth: {token: ""}};
			}
			if (scheme.type === "http" && String(scheme.scheme ?? "").toLowerCase() === "basic") {
				return {authMode: "basic", auth: {username: "", password: ""}};
			}
			if (String(scheme.type).toLowerCase() === "basic") {
				return {authMode: "basic", auth: {username: "", password: ""}};
			}
			if (String(scheme.type).toLowerCase() === "apiKey" && /bearer/i.test(name)) {
				return {authMode: "bearer", auth: {token: ""}};
			}
		}
	}
	return {authMode: "none", auth: {}};
}

function ensureFolderPath(
	root: {folders: PortableFolder[]; requests: PortableRequest[]},
	parts: string[]
): {folders: PortableFolder[]; requests: PortableRequest[]} {
	let cursor = root;
	for (const part of parts) {
		const name = part.trim();
		if (!name) continue;
		let next = cursor.folders.find((f) => f.name === name);
		if (!next) {
			next = {name, headers: [], folders: [], requests: []};
			cursor.folders.push(next);
		}
		cursor = next;
	}
	return cursor;
}

export function looksLikeOpenApi(doc: unknown): boolean {
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
	const oas = doc as OasDoc;
	return oas.openapi != null || oas.swagger != null || (oas.paths != null && typeof oas.paths === "object");
}

function swagger2ToOas3(doc: OasDoc, opts?: {includeHost?: boolean; includeBasePath?: boolean}): OasDoc {
	const host =
		opts?.includeHost === false ? "" : String(doc.host ?? "").trim().replace(/\/$/, "");
	const basePath =
		opts?.includeBasePath === false ? "" : String(doc.basePath ?? "").replace(/\/$/, "");
	const prefix = `${host}${basePath}`;
	const consumes = Array.isArray(doc.consumes) ? doc.consumes : ["application/json"];
	const paths: Record<string, OasPathItem> = {};
	for (const [rawPath, item] of Object.entries(doc.paths ?? {})) {
		const fullPath = `${prefix}${rawPath.startsWith("/") ? rawPath : `/${rawPath}`}` || "/";
		const outItem: OasPathItem = {};
		if (Array.isArray(item.parameters)) {
			outItem.parameters = item.parameters;
		}
		for (const [key, value] of Object.entries(item)) {
			if (key === "parameters") continue;
			if (!HTTP_METHODS.has(key.toLowerCase()) || !value || typeof value !== "object") continue;
			const op = value as OasOperation & {
				parameters?: Array<OasParameter & {in?: string; schema?: unknown; type?: string}>;
				consumes?: string[];
			};
			const parameters: OasParameter[] = [];
			let requestBody: OasRequestBody | undefined;
			const formProperties: Record<string, {type?: string; format?: string; example?: unknown; default?: unknown}> =
				{};
			let hasFormFile = false;
			const opConsumes = Array.isArray(op.consumes) ? op.consumes : consumes;
			for (const p of op.parameters ?? []) {
				if (p.in === "body") {
					const ctype = opConsumes[0] ?? "application/json";
					requestBody = {
						content: {
							[ctype]: {
								schema: (p.schema as OasMedia["schema"]) ?? {example: {}},
								example: (p.schema as {example?: unknown} | undefined)?.example
							}
						}
					};
				} else if (p.in === "formData") {
					const name = String(p.name ?? "");
					if (!name) continue;
					const isFile = String(p.type ?? "") === "file";
					if (isFile) hasFormFile = true;
					const example = paramExample(p);
					formProperties[name] = isFile
						? {type: "file", format: "binary"}
						: {
								type: String(p.type ?? "string"),
								...(example ? {example} : {}),
								...((p as {default?: unknown}).default !== undefined
									? {default: (p as {default?: unknown}).default}
									: {})
							};
				} else {
					parameters.push(p);
				}
			}
			if (Object.keys(formProperties).length) {
				const useMultipart =
					hasFormFile ||
					opConsumes.some((c) => String(c).toLowerCase().includes("multipart/form-data"));
				const ctype = useMultipart ? "multipart/form-data" : "application/x-www-form-urlencoded";
				requestBody = {
					content: {
						[ctype]: {
							schema: {type: "object", properties: formProperties}
						}
					}
				};
			}
			outItem[key.toLowerCase()] = {
				summary: op.summary,
				operationId: op.operationId,
				tags: op.tags,
				parameters,
				...(requestBody ? {requestBody} : {}),
				security: op.security,
				responses: op.responses ?? {"200": {description: "OK"}}
			};
		}
		paths[fullPath || "/"] = outItem;
	}

	const securitySchemes: Record<string, OasSecurityScheme> = {};
	for (const [name, def] of Object.entries(doc.securityDefinitions ?? {})) {
		if (def.type === "basic") {
			securitySchemes[name] = {type: "http", scheme: "basic"};
		} else if (def.type === "apiKey") {
			securitySchemes[name] = {type: "apiKey", name: def.name, in: def.in};
		} else if (def.type === "oauth2") {
			securitySchemes[name] = {type: "oauth2", flows: def.flows};
		} else {
			securitySchemes[name] = def;
		}
	}

	return {
		openapi: "3.0.3",
		info: doc.info ?? {title: "imported", version: "1.0.0"},
		paths,
		components: {securitySchemes},
		security: doc.security
	};
}

function formItemsFromSchema(properties: Record<string, unknown> | undefined): PortableFormItem[] {
	if (!properties || typeof properties !== "object") return [];
	return Object.entries(properties).map(([key, raw]) => {
		const prop =
			raw && typeof raw === "object" && !Array.isArray(raw)
				? (raw as {type?: string; format?: string; example?: unknown; default?: unknown})
				: {};
		const kind = prop.format === "binary" || prop.type === "file" ? "file" : "text";
		const value =
			kind === "file"
				? ""
				: prop.example !== undefined
					? String(prop.example)
					: prop.default !== undefined
						? String(prop.default)
						: "";
		return {key, value, enabled: true, kind};
	});
}

function resolveBodyFromRequest(
	body: OasRequestBody | undefined
): {
	bodyMode: string;
	bodyText: string;
	formItems?: PortableFormItem[];
} {
	const content = body?.content;
	if (!content) return {bodyMode: "none", bodyText: ""};
	const multipart = content["multipart/form-data"];
	if (multipart) {
		return {
			bodyMode: "multipart",
			bodyText: "",
			formItems: formItemsFromSchema(multipart.schema?.properties)
		};
	}
	const urlencoded = content["application/x-www-form-urlencoded"];
	if (urlencoded) {
		return {
			bodyMode: "urlencoded",
			bodyText: "",
			formItems: formItemsFromSchema(urlencoded.schema?.properties).map((item) => ({
				...item,
				kind: "text" as const
			}))
		};
	}
	const hasJsonBody = Boolean(content["application/json"]);
	const hasBody = Object.keys(content).length > 0;
	return {
		bodyMode: hasJsonBody ? "json" : hasBody ? "raw" : "none",
		bodyText: hasBody ? requestBodyExample(body) : ""
	};
}

function operationToRequest(
	method: string,
	path: string,
	op: OasOperation,
	pathParams: OasParameter[],
	schemes: Record<string, OasSecurityScheme>,
	docSecurity: Record<string, string[]>[] | undefined
): PortableRequest {
	const params = [...pathParams, ...(op.parameters ?? [])];
	const query: PortableKv[] = [];
	const headers: PortableKv[] = [];
	const pathKv: PortableKv[] = [];
	for (const p of params) {
		const kv = {key: String(p.name ?? ""), value: paramExample(p), enabled: true};
		if (p.in === "query") query.push(kv);
		else if (p.in === "header") headers.push(kv);
		else if (p.in === "path") pathKv.push(kv);
	}
	const body = resolveBodyFromRequest(op.requestBody);
	const auth = resolveAuth(op.security, docSecurity, schemes);
	const name =
		String(op.summary ?? "").trim() ||
		String(op.operationId ?? "").trim() ||
		`${method.toUpperCase()} ${path}`;
	return {
		name,
		method: method.toUpperCase(),
		url: path,
		path: pathKv,
		query,
		headers,
		...(body.formItems ? {formItems: body.formItems} : {}),
		bodyMode: body.bodyMode,
		bodyText: body.bodyText,
		authMode: auth.authMode,
		auth: auth.auth,
		description: "",
		bodyParamKeys: bodyParamKeys(op.requestBody)
	};
}

export function parseOpenApiOrSwagger(
	doc: unknown,
	opts?: {preferApifoxFolder?: boolean; includeSwaggerHost?: boolean; publicContextPath?: string}
): PortableCollection {
	if (!looksLikeOpenApi(doc)) {
		throw httpIoError(400, "不是 OpenAPI 格式");
	}
	let oas = doc as OasDoc;
	if (String(oas.swagger) === "2.0") {
		const specBase = String(oas.basePath ?? "").replace(/\/$/, "");
		const publicCtx = String(opts?.publicContextPath ?? "").replace(/\/$/, "");
		const includeBasePath =
			opts?.includeSwaggerHost !== false ||
			!publicCtx ||
			specBase === publicCtx ||
			specBase.startsWith(`${publicCtx}/`);
		oas = swagger2ToOas3(oas, {
			includeHost: opts?.includeSwaggerHost !== false,
			includeBasePath
		});
	}
	const title = String(oas.info?.title ?? "").trim() || "imported";
	const schemes = oas.components?.securitySchemes ?? {};
	const root: {folders: PortableFolder[]; requests: PortableRequest[]} = {
		folders: [],
		requests: []
	};
	for (const [path, item] of Object.entries(oas.paths ?? {})) {
		if (!item || typeof item !== "object") continue;
		const pathParams = Array.isArray(item.parameters) ? item.parameters : [];
		for (const [key, value] of Object.entries(item)) {
			if (key === "parameters") continue;
			if (!HTTP_METHODS.has(key.toLowerCase()) || !value || typeof value !== "object") continue;
			const op = value as OasOperation;
			const req = operationToRequest(key, path, op, pathParams, schemes, oas.security);
			const apifoxFolder =
				opts?.preferApifoxFolder && typeof op["x-apifox-folder"] === "string"
					? op["x-apifox-folder"]
					: null;
			const tag =
				apifoxFolder != null
					? apifoxFolder
					: Array.isArray(op.tags) && op.tags.length
						? String(op.tags[0])
						: "";
			if (!tag) {
				root.requests.push(req);
			} else {
				const parts = tag.split("/").filter(Boolean);
				const folder = ensureFolderPath(root, parts);
				folder.requests.push(req);
			}
		}
	}
	return {
		name: title,
		headers: [],
		variables: [],
		folders: root.folders,
		requests: root.requests
	};
}

function parseOpenApiText(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		try {
			return yamlParse(text);
		} catch {
			throw httpIoError(400, "不是 OpenAPI 格式");
		}
	}
}

function kvToParameters(items: PortableKv[], location: "query" | "header"): OasParameter[] {
	return items
		.filter((h) => h.enabled !== false)
		.map((h) => ({
			name: h.key,
			in: location,
			required: false,
			schema: {type: "string"},
			example: h.value
		}));
}

function requestToOperation(
	req: PortableRequest,
	folderPath: string | null,
	folderExt: OpenApiFolderExt = "tag"
): OasOperation {
	const urlQuery = queryFromUrl(req.url);
	const query = mergeQuery(req.query.filter((q) => q.enabled !== false), urlQuery);
	const parameters = [
		...kvToParameters(query, "query"),
		...kvToParameters(req.headers, "header")
	];
	const folderMeta =
		folderPath == null || folderPath === ""
			? {}
			: folderExt === "x-apifox-folder"
				? {"x-apifox-folder": folderPath}
				: {tags: [folderPath]};
	const op: OasOperation = {
		summary: req.name,
		...folderMeta,
		...(parameters.length ? {parameters} : {}),
		responses: {"200": {description: "OK"}}
	};
	if (req.bodyMode === "json" || (req.bodyMode !== "none" && req.bodyText)) {
		let example: unknown = req.bodyText || "{}";
		if (req.bodyMode === "json") {
			try {
				example = JSON.parse(req.bodyText || "{}");
			} catch {
				example = req.bodyText || "{}";
			}
		}
		op.requestBody = {
			content: {
				"application/json": {
					example
				}
			}
		};
	}
	if (req.authMode === "bearer") {
		op.security = [{bearerAuth: []}];
	} else if (req.authMode === "basic") {
		op.security = [{basicAuth: []}];
	}
	return op;
}

function collectionToOpenApi(col: PortableCollection, folderExt: OpenApiFolderExt = "tag"): OasDoc {
	const paths: Record<string, OasPathItem> = {};
	let needsBearer = false;
	let needsBasic = false;

	const add = (req: PortableRequest, folderPath: string | null) => {
		const path = urlToPath(req.url) || "/";
		const method = (req.method || "GET").toLowerCase();
		if (!paths[path]) paths[path] = {};
		const op = requestToOperation(req, folderPath, folderExt);
		if (req.authMode === "bearer") needsBearer = true;
		if (req.authMode === "basic") needsBasic = true;
		paths[path][method] = op;
	};

	const walk = (folder: PortableFolder, parent: string) => {
		const folderPath = parent ? `${parent}/${folder.name}` : folder.name;
		for (const r of folder.requests) add(r, folderPath);
		for (const f of folder.folders) walk(f, folderPath);
	};

	for (const r of col.requests) add(r, null);
	for (const f of col.folders) walk(f, "");

	const securitySchemes: Record<string, OasSecurityScheme> = {};
	if (needsBearer) securitySchemes.bearerAuth = {type: "http", scheme: "bearer"};
	if (needsBasic) securitySchemes.basicAuth = {type: "http", scheme: "basic"};

	return {
		openapi: "3.0.3",
		info: {title: col.name, version: "1.0.0"},
		paths,
		...(Object.keys(securitySchemes).length
			? {components: {securitySchemes}}
			: {})
	};
}

export function openapiEncode(
	bundle: PortableBundle,
	opts?: {folderExt?: OpenApiFolderExt}
): {name: string; text: string}[] {
	const folderExt = opts?.folderExt ?? "tag";
	return bundle.collections.map((col) => ({
		name: `${safeFilePart(col.name)}.openapi.json`,
		text: JSON.stringify(collectionToOpenApi(col, folderExt), null, 2)
	}));
}

export function openapiDecode(files: {filename: string; text: string}[]): PortableBundle {
	const collections: PortableCollection[] = [];
	for (const file of files) {
		const doc = parseOpenApiText(file.text);
		collections.push(parseOpenApiOrSwagger(doc));
	}
	if (!collections.length) {
		throw httpIoError(400, "不是 OpenAPI 格式");
	}
	return {collections, environments: []};
}
