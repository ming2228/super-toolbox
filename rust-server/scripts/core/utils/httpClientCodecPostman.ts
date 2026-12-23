import {httpIoError} from "../../storage/native.js";
import type {
	PortableBundle,
	PortableCollection,
	PortableEnvironment,
	PortableFolder,
	PortableFormItem,
	PortableKv,
	PortableRequest,
	PortableVar
} from "./httpClientPortable.js";

const POSTMAN_COLLECTION_SCHEMA =
	"https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const POSTMAN_COLLECTION_SUFFIX = ".postman_collection.json";
const POSTMAN_ENVIRONMENT_SUFFIX = ".postman_environment.json";

type PostmanKv = {
	key?: string;
	value?: string;
	disabled?: boolean;
	enabled?: boolean;
	type?: string;
	src?: string | string[];
};
type PostmanUrl = string | {raw?: string; query?: PostmanKv[]};
type PostmanAuth = {
	type?: string;
	bearer?: PostmanKv[];
	basic?: PostmanKv[];
	apikey?: PostmanKv[];
};
type PostmanBody = {
	mode?: string;
	raw?: string;
	urlencoded?: PostmanKv[];
	formdata?: PostmanKv[];
	options?: {raw?: {language?: string}};
};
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
};
type PostmanCollection = {
	info?: {name?: string; schema?: string};
	item?: PostmanItem[];
	variable?: PostmanKv[];
};
type PostmanEnvironment = {
	name?: string;
	values?: PostmanKv[];
};

function safeFilePart(name: string): string {
	return name.replace(/[\\/:*?"<>|]/g, "_");
}

function kvToPostman(items: PortableKv[]): PostmanKv[] {
	return items.map((h) => ({
		key: h.key,
		value: h.value,
		disabled: h.enabled === false
	}));
}

function postmanToKv(items: PostmanKv[] | undefined): PortableKv[] {
	return (items ?? []).map((h) => ({
		key: String(h.key ?? ""),
		value: String(h.value ?? ""),
		enabled: h.disabled !== true
	}));
}

function varsToPostman(variables: PortableVar[]): PostmanKv[] {
	return variables.map((v) => ({
		key: v.key,
		value: v.value,
		enabled: true,
		type: v.isSecret ? "secret" : "default"
	}));
}

function postmanToVars(items: PostmanKv[] | undefined): PortableVar[] {
	return (items ?? []).map((v) => ({
		key: String(v.key ?? ""),
		value: String(v.value ?? ""),
		isSecret: v.type === "secret"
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

function parseUrl(url: PostmanUrl | undefined): {raw: string; query: PortableKv[]} {
	if (typeof url === "string") return {raw: url, query: []};
	if (url && typeof url === "object") {
		return {raw: String(url.raw ?? ""), query: postmanToKv(url.query)};
	}
	return {raw: "", query: []};
}

function parseAuth(auth: PostmanAuth | undefined): {
	authMode: string;
	auth: PortableRequest["auth"];
} {
	const type = auth?.type ?? "noauth";
	if (type === "apikey" && authKey(auth?.apikey, "in") === "header" && authKey(auth?.apikey, "key").toLowerCase() === "authorization") {
		const value = authKey(auth?.apikey, "value");
		const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+) (.*)$/s.exec(value);
		if (match) return {authMode: "custom", auth: {scheme: match[1], token: match[2]}};
	}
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

function parseBody(body: PostmanBody | undefined): {
	bodyMode: string;
	bodyText: string;
	formItems?: PortableFormItem[];
} {
	if (!body?.mode || body.mode === "none") return {bodyMode: "none", bodyText: ""};
	if (body.mode === "raw") {
		const lang = body.options?.raw?.language;
		return {
			bodyMode: lang === "json" ? "json" : "raw",
			bodyText: String(body.raw ?? "")
		};
	}
	if (body.mode === "urlencoded") {
		const formItems: PortableFormItem[] = (body.urlencoded ?? []).map((item) => ({
			key: String(item.key ?? ""),
			value: String(item.value ?? ""),
			enabled: item.disabled !== true,
			kind: "text" as const
		}));
		return {
			bodyMode: "urlencoded",
			bodyText: serializeUrlEncoded(body.urlencoded),
			formItems
		};
	}
	if (body.mode === "formdata") {
		const formItems: PortableFormItem[] = (body.formdata ?? []).map((item) => {
			const kind = item.type === "file" ? ("file" as const) : ("text" as const);
			return {
				key: String(item.key ?? ""),
				value: kind === "file" ? "" : String(item.value ?? ""),
				enabled: item.disabled !== true,
				kind
			};
		});
		return {bodyMode: "multipart", bodyText: "", formItems};
	}
	return {bodyMode: "raw", bodyText: String(body.raw ?? "")};
}

function formItemsToPostman(items: PortableFormItem[] | undefined): PostmanKv[] {
	return (items ?? []).map((item) => {
		if (item.kind === "file") {
			return {
				key: item.key,
				type: "file",
				src: item.value || undefined,
				disabled: item.enabled === false
			};
		}
		return {
			key: item.key,
			type: "text",
			value: item.value,
			disabled: item.enabled === false
		};
	});
}

function requestToPostman(req: PortableRequest): PostmanItem {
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
		const urlencoded =
			req.formItems && req.formItems.length
				? req.formItems
						.filter((f) => f.kind !== "file")
						.map((f) => ({
							key: f.key,
							value: f.value,
							disabled: f.enabled === false
						}))
				: parseUrlEncoded(req.bodyText);
		body = {mode: "urlencoded", urlencoded};
	} else if (req.bodyMode === "multipart") {
		body = {mode: "formdata", formdata: formItemsToPostman(req.formItems)};
	}
	let auth: PostmanAuth | undefined;
	if (req.authMode === "bearer") {
		auth = {
			type: "bearer",
			bearer: [{key: "token", value: req.auth.token ?? "", type: "string"}]
		};
	} else if (req.authMode === "custom") {
		auth = {type: "apikey", apikey: [
			{key: "in", value: "header", type: "string"},
			{key: "key", value: "Authorization", type: "string"},
			{key: "value", value: `${(req.auth.scheme ?? "").trim()} ${req.auth.token ?? ""}`, type: "string"}
		]};
	} else if (req.authMode === "basic") {
		auth = {
			type: "basic",
			basic: [
				{key: "username", value: req.auth.username ?? ""},
				{key: "password", value: req.auth.password ?? ""}
			]
		};
	}
	return {
		name: req.name,
		request: {
			method: req.method,
			url,
			header: kvToPostman(req.headers),
			...(body ? {body} : {}),
			...(auth ? {auth} : {}),
			...(req.description ? {description: req.description} : {})
		}
	};
}

function folderToPostman(folder: PortableFolder): PostmanItem {
	return {
		name: folder.name,
		item: [...folder.folders.map(folderToPostman), ...folder.requests.map(requestToPostman)]
	};
}

function collectionToPostman(col: PortableCollection): PostmanCollection {
	return {
		info: {name: col.name, schema: POSTMAN_COLLECTION_SCHEMA},
		item: [...col.folders.map(folderToPostman), ...col.requests.map(requestToPostman)],
		variable: varsToPostman(col.variables)
	};
}

function environmentToPostman(env: PortableEnvironment): PostmanEnvironment {
	return {
		name: env.name,
		values: varsToPostman(env.variables)
	};
}

function parseJsonFile(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw httpIoError(400, "不是 Postman 格式");
	}
}

function isPostmanCollection(json: unknown): json is PostmanCollection {
	if (!json || typeof json !== "object") return false;
	const info = (json as PostmanCollection).info;
	if (!info || typeof info !== "object") return false;
	const schema = String(info.schema ?? "");
	return schema.includes("getpostman.com") || schema.includes("postman");
}

function isPostmanEnvironment(json: unknown): json is PostmanEnvironment {
	if (!json || typeof json !== "object") return false;
	const env = json as PostmanEnvironment;
	return typeof env.name === "string" && Array.isArray(env.values);
}

function postmanItemToRequest(item: PostmanItem): PortableRequest {
	const req = item.request!;
	const url = parseUrl(req.url);
	const auth = parseAuth(req.auth);
	const body = parseBody(req.body);
	return {
		name: String(item.name ?? "").trim() || "untitled",
		method: req.method ?? "GET",
		url: url.raw,
		query: url.query,
		headers: postmanToKv(req.header),
		...(body.formItems ? {formItems: body.formItems} : {}),
		bodyMode: body.bodyMode,
		bodyText: body.bodyText,
		authMode: auth.authMode,
		auth: auth.auth,
		description: req.description ?? ""
	};
}

function postmanItemToFolder(item: PostmanItem): PortableFolder {
	const children = Array.isArray(item.item) ? item.item : [];
	const folders: PortableFolder[] = [];
	const requests: PortableRequest[] = [];
	for (const child of children) {
		if (child.request) {
			requests.push(postmanItemToRequest(child));
		} else if (Array.isArray(child.item)) {
			folders.push(postmanItemToFolder(child));
		}
	}
	return {
		name: String(item.name ?? "").trim() || "untitled",
		headers: [],
		folders,
		requests
	};
}

function itemsToPortable(items: PostmanItem[]): {
	folders: PortableFolder[];
	requests: PortableRequest[];
} {
	const folders: PortableFolder[] = [];
	const requests: PortableRequest[] = [];
	for (const item of items) {
		if (item.request) {
			requests.push(postmanItemToRequest(item));
		} else if (Array.isArray(item.item)) {
			folders.push(postmanItemToFolder(item));
		}
	}
	return {folders, requests};
}

function postmanToPortableCollection(json: PostmanCollection): PortableCollection {
	const name = String(json.info?.name ?? "").trim();
	if (!name) throw httpIoError(400, "集合名称不能为空");
	const tree = itemsToPortable(Array.isArray(json.item) ? json.item : []);
	return {
		name,
		headers: [],
		variables: postmanToVars(json.variable),
		folders: tree.folders,
		requests: tree.requests
	};
}

function postmanToPortableEnvironment(json: PostmanEnvironment): PortableEnvironment {
	const name = String(json.name ?? "").trim();
	if (!name) throw httpIoError(400, "环境名称不能为空");
	return {name, variables: postmanToVars(json.values)};
}

export function postmanEncode(bundle: PortableBundle): {name: string; text: string}[] {
	const files: {name: string; text: string}[] = [];
	for (const col of bundle.collections) {
		files.push({
			name: `collection-${safeFilePart(col.name)}${POSTMAN_COLLECTION_SUFFIX}`,
			text: JSON.stringify(collectionToPostman(col), null, 2)
		});
	}
	for (const env of bundle.environments) {
		files.push({
			name: `environment-${safeFilePart(env.name)}${POSTMAN_ENVIRONMENT_SUFFIX}`,
			text: JSON.stringify(environmentToPostman(env), null, 2)
		});
	}
	return files;
}

export function postmanDecode(files: {filename: string; text: string}[]): PortableBundle {
	const collections: PortableCollection[] = [];
	const environments: PortableEnvironment[] = [];
	for (const file of files) {
		const json = parseJsonFile(file.text);
		if (isPostmanCollection(json)) {
			collections.push(postmanToPortableCollection(json));
			continue;
		}
		if (isPostmanEnvironment(json)) {
			environments.push(postmanToPortableEnvironment(json));
			continue;
		}
		throw httpIoError(400, "不是 Postman 格式");
	}
	return {collections, environments};
}
