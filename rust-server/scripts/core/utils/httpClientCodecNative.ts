import {httpIoError} from "../../storage/native.js";
import type {
	PortableBundle,
	PortableCase,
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
const NT_COLLECTION_SUFFIX = ".nt-collection.json";
const NT_ENVIRONMENT_SUFFIX = ".nt-environment.json";
const POSTMAN_COLLECTION_SUFFIX = ".postman_collection.json";
const POSTMAN_ENVIRONMENT_SUFFIX = ".postman_environment.json";

type PostmanKv = {
	key?: string;
	value?: string;
	disabled?: boolean;
	enabled?: boolean;
	type?: string;
	src?: string | string[];
	isSecret?: boolean;
};
type PostmanUrl = string | {raw?: string; query?: PostmanKv[]};
type PostmanAuth = {
	type?: string;
	bearer?: PostmanKv[];
	basic?: PostmanKv[];
	custom?: PostmanKv[];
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
		path?: PortableKv[];
	};
	path?: PortableKv[];
	event?: PostmanEvent[];
	id?: string;
	header?: PostmanKv[];
	skipInheritPre?: string[];
	skipInheritPost?: string[];
	skipInheritHeaders?: string[];
	inheritPre?: boolean;
	inheritPost?: boolean;
	preOps?: unknown[];
	postOps?: unknown[];
	assertions?: unknown[];
	cases?: PortableCase[];
};
type PostmanCollection = {
	info?: {name?: string; schema?: string};
	item?: PostmanItem[];
	variable?: PostmanKv[];
	id?: string;
	header?: PostmanKv[];
	preOps?: unknown[];
	postOps?: unknown[];
	mockEnabled?: boolean;
	mockPort?: number;
};
type PostmanEnvironment = {
	name?: string;
	values?: PostmanKv[];
};

function safeFilePart(name: string): string {
	return name.replace(/[\\/:*?"<>|]/g, "_");
}

function scriptExec(text: string): string[] {
	return text.split("\n");
}

function scriptText(exec: unknown): string {
	if (Array.isArray(exec)) return exec.map(String).join("\n");
	if (typeof exec === "string") return exec;
	return "";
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

function varIsSecret(item: PostmanKv): boolean {
	if (item.isSecret === true) return true;
	return item.type === "secret";
}

function varsToPostman(variables: PortableVar[]): PostmanKv[] {
	return variables.map((v) => ({
		key: v.key,
		value: v.value,
		enabled: true,
		type: v.isSecret ? "secret" : "default",
		isSecret: v.isSecret
	}));
}

function postmanToVars(items: PostmanKv[] | undefined): PortableVar[] {
	return (items ?? []).map((v) => ({
		key: String(v.key ?? ""),
		value: String(v.value ?? ""),
		isSecret: varIsSecret(v)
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
		auth = {type: "custom", custom: [
			{key: "scheme", value: req.auth.scheme ?? ""},
			{key: "token", value: req.auth.token ?? ""}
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
	const preScript = req.native?.preScript ?? "";
	const postScript = req.native?.postScript ?? "";
	const event: PostmanEvent[] = [];
	if (preScript) {
		event.push({
			listen: "prerequest",
			script: {type: "text/javascript", exec: scriptExec(preScript)}
		});
	}
	if (postScript) {
		event.push({
			listen: "test",
			script: {type: "text/javascript", exec: scriptExec(postScript)}
		});
	}
	const cases = req.native?.cases ?? [];
	return {
		name: req.name,
		id: req.native?.id,
		...(req.path?.length ? {path: req.path} : {}),
		request: {
			method: req.method,
			url,
			header: kvToPostman(req.headers),
			...(body ? {body} : {}),
			...(auth ? {auth} : {}),
			...(req.description ? {description: req.description} : {}),
			...(req.path?.length ? {path: req.path} : {})
		},
		skipInheritPre: req.native?.skipInheritPre ?? [],
		skipInheritPost: req.native?.skipInheritPost ?? [],
		skipInheritHeaders: req.native?.skipInheritHeaders ?? [],
		preOps: req.native?.preOps ?? [],
		postOps: req.native?.postOps ?? [],
		assertions: req.native?.assertions ?? [],
		...(cases.length ? {cases} : {}),
		...(event.length ? {event} : {})
	};
}

function folderToPostman(folder: PortableFolder): PostmanItem {
	return {
		name: folder.name,
		id: folder.native?.id,
		header: kvToPostman(folder.headers),
		skipInheritPre: folder.native?.skipInheritPre ?? [],
		skipInheritPost: folder.native?.skipInheritPost ?? [],
		skipInheritHeaders: folder.native?.skipInheritHeaders ?? [],
		preOps: folder.native?.preOps ?? [],
		postOps: folder.native?.postOps ?? [],
		item: [
			...folder.folders.map(folderToPostman),
			...folder.requests.map(requestToPostman)
		]
	};
}

function collectionToPostman(col: PortableCollection): PostmanCollection {
	return {
		info: {name: col.name, schema: POSTMAN_COLLECTION_SCHEMA},
		id: col.native?.id,
		header: kvToPostman(col.headers),
		preOps: col.native?.preOps ?? [],
		postOps: col.native?.postOps ?? [],
		mockEnabled: col.native?.mockEnabled,
		mockPort: col.native?.mockPort,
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

export function nativeEncode(bundle: PortableBundle): {name: string; text: string}[] {
	const files: {name: string; text: string}[] = [];
	for (const col of bundle.collections) {
		files.push({
			name: `collection-${safeFilePart(col.name)}${NT_COLLECTION_SUFFIX}`,
			text: JSON.stringify(collectionToPostman(col), null, 2)
		});
	}
	for (const env of bundle.environments) {
		files.push({
			name: `environment-${safeFilePart(env.name)}${NT_ENVIRONMENT_SUFFIX}`,
			text: JSON.stringify(environmentToPostman(env), null, 2)
		});
	}
	return files;
}

function parseJsonFile(text: string, label: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw httpIoError(400, `${label} 文件损坏`);
	}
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
	auth: PortableCase["auth"];
} {
	const type = auth?.type ?? "noauth";
	if (type === "custom") {
		return {authMode: "custom", auth: {scheme: authKey(auth?.custom, "scheme"), token: authKey(auth?.custom, "token")}};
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

function eventScript(events: PostmanEvent[] | undefined, listen: string): string {
	const found = (events ?? []).find((e) => e.listen === listen);
	return scriptText(found?.script?.exec);
}

function readSkipArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.map((x) => String(x));
}

function skipFromItem(
	item: PostmanItem,
	key: "skipInheritPre" | "skipInheritPost" | "skipInheritHeaders",
	inheritFalse: boolean,
	ancestorIds: string[]
): string[] {
	const skip = readSkipArray(item[key]);
	if (skip !== undefined) return skip;
	if (inheritFalse) return [...ancestorIds];
	return [];
}

function asCases(value: unknown): PortableCase[] {
	if (!Array.isArray(value)) return [];
	return value as PortableCase[];
}

function postmanItemToRequest(item: PostmanItem, ancestorIds: string[]): PortableRequest {
	const req = item.request!;
	const url = parseUrl(req.url);
	const auth = parseAuth(req.auth);
	const body = parseBody(req.body);
	const preScript = eventScript(item.event, "prerequest");
	const postScript = eventScript(item.event, "test");
	const path = Array.isArray(item.path) ? item.path : Array.isArray(req.path) ? req.path : undefined;
	return {
		name: String(item.name ?? "").trim() || "untitled",
		method: req.method ?? "GET",
		url: url.raw,
		...(path?.length ? {path} : {}),
		query: url.query,
		headers: postmanToKv(req.header),
		...(body.formItems ? {formItems: body.formItems} : {}),
		bodyMode: body.bodyMode,
		bodyText: body.bodyText,
		authMode: auth.authMode,
		auth: auth.auth,
		description: req.description ?? "",
		native: {
			id: typeof item.id === "string" ? item.id : undefined,
			preOps: Array.isArray(item.preOps) ? item.preOps : [],
			postOps: Array.isArray(item.postOps) ? item.postOps : [],
			assertions: Array.isArray(item.assertions) ? item.assertions : [],
			preScript,
			postScript,
			skipInheritPre: skipFromItem(item, "skipInheritPre", item.inheritPre === false, ancestorIds),
			skipInheritPost: skipFromItem(item, "skipInheritPost", item.inheritPost === false, ancestorIds),
			skipInheritHeaders: skipFromItem(item, "skipInheritHeaders", false, ancestorIds),
			cases: asCases(item.cases)
		}
	};
}

function postmanItemToFolder(item: PostmanItem, ancestorIds: string[]): PortableFolder {
	const folderNativeId = typeof item.id === "string" ? item.id : undefined;
	const childAncestors = folderNativeId ? [...ancestorIds, folderNativeId] : ancestorIds;
	const children = Array.isArray(item.item) ? item.item : [];
	const folders: PortableFolder[] = [];
	const requests: PortableRequest[] = [];
	for (const child of children) {
		if (child.request) {
			requests.push(postmanItemToRequest(child, childAncestors));
		} else if (Array.isArray(child.item)) {
			folders.push(postmanItemToFolder(child, childAncestors));
		}
	}
	return {
		name: String(item.name ?? "").trim() || "untitled",
		headers: postmanToKv(item.header),
		folders,
		requests,
		native: {
			id: folderNativeId,
			preOps: Array.isArray(item.preOps) ? item.preOps : [],
			postOps: Array.isArray(item.postOps) ? item.postOps : [],
			skipInheritPre: skipFromItem(item, "skipInheritPre", item.inheritPre === false, ancestorIds),
			skipInheritPost: skipFromItem(item, "skipInheritPost", item.inheritPost === false, ancestorIds),
			skipInheritHeaders: skipFromItem(item, "skipInheritHeaders", false, ancestorIds)
		}
	};
}

function itemsToPortable(
	items: PostmanItem[],
	ancestorIds: string[]
): {folders: PortableFolder[]; requests: PortableRequest[]} {
	const folders: PortableFolder[] = [];
	const requests: PortableRequest[] = [];
	for (const item of items) {
		if (item.request) {
			requests.push(postmanItemToRequest(item, ancestorIds));
		} else if (Array.isArray(item.item)) {
			folders.push(postmanItemToFolder(item, ancestorIds));
		}
	}
	return {folders, requests};
}

function postmanToPortableCollection(json: PostmanCollection): PortableCollection {
	const name = String(json.info?.name ?? "").trim();
	if (!name) throw httpIoError(400, "集合名称不能为空");
	const id = typeof json.id === "string" ? json.id : undefined;
	const ancestorIds = id ? [id] : [];
	const tree = itemsToPortable(Array.isArray(json.item) ? json.item : [], ancestorIds);
	return {
		name,
		headers: postmanToKv(json.header),
		variables: postmanToVars(json.variable),
		folders: tree.folders,
		requests: tree.requests,
		native: {
			id,
			preOps: Array.isArray(json.preOps) ? json.preOps : [],
			postOps: Array.isArray(json.postOps) ? json.postOps : [],
			mockEnabled: json.mockEnabled,
			mockPort: json.mockPort
		}
	};
}

function postmanToPortableEnvironment(json: PostmanEnvironment): PortableEnvironment {
	const name = String(json.name ?? "").trim();
	if (!name) throw httpIoError(400, "环境名称不能为空");
	return {name, variables: postmanToVars(json.values)};
}

function fileBase(filename: string): string {
	return filename.replace(/^.*[/\\]/, "");
}

function isCollectionFile(base: string): boolean {
	return (
		base.includes("nt-collection") ||
		base.includes("postman_collection") ||
		base.endsWith(NT_COLLECTION_SUFFIX) ||
		base.endsWith(POSTMAN_COLLECTION_SUFFIX) ||
		base.startsWith("collection-")
	);
}

function isEnvironmentFile(base: string): boolean {
	return (
		base.includes("nt-environment") ||
		base.includes("postman_environment") ||
		base.endsWith(NT_ENVIRONMENT_SUFFIX) ||
		base.endsWith(POSTMAN_ENVIRONMENT_SUFFIX) ||
		base.startsWith("environment-")
	);
}

export function nativeDecode(files: {filename: string; text: string}[]): PortableBundle {
	const collections: PortableCollection[] = [];
	const environments: PortableEnvironment[] = [];
	for (const file of files) {
		const base = fileBase(file.filename);
		if (isCollectionFile(base)) {
			const json = parseJsonFile(file.text, "collection") as PostmanCollection;
			collections.push(postmanToPortableCollection(json));
			continue;
		}
		if (isEnvironmentFile(base)) {
			const json = parseJsonFile(file.text, "environment") as PostmanEnvironment;
			environments.push(postmanToPortableEnvironment(json));
		}
	}
	if (!collections.length && !environments.length) {
		throw httpIoError(400, "不是 native 格式");
	}
	return {collections, environments};
}
