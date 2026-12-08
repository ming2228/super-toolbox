import {applyStoredCookies, storeSetCookie} from "./httpClientCookie.js";
import {isAuthTokenReference} from "./httpClientAuth.js";
import {setRequestHeader} from "./httpClientHeaders.js";
import {runAssertions, resolveOps, runOps, type OpsRuntime} from "./httpClientOps.js";
import {applyPathParams, splitUrlQuery} from "./httpClientUrlParams.js";
import {mockThenInterpolate, applyMockJs as applyLoopMock} from "./httpClientMockJs.js";
import {referencedEnvVarNames, resolveMergedVars} from "./httpClientVars.js";
import type {PmResponse, PmSendRequestFn} from "./httpClientScript.js";
import {prepareScriptBody, applyScriptBody} from "./httpClientScriptRequest.js";
import {resolveRequestInherit} from "./httpClientInherit.js";
import {
	appendSendLog,
	getActiveEnvironmentId,
	getRequest,
	getRequestCase,
	putEnvVar,
	readCollectionVarRecords,
	readEnvVarRecords,
	type HttpSendSnapshot
} from "./httpClientStore.js";
import type {
	HttpAssertion,
	HttpAuth,
	HttpAuthMode,
	HttpBodyMode,
	HttpFormItem,
	HttpKvItem,
	HttpMethod,
	HttpOp
} from "./httpClientTypes.js";
import http from "node:http";
import https from "node:https";
import {Readable} from "node:stream";
import {hasJsonVariables, interpolateJsonTemplate} from "../../../shared/httpClientLoopValues.js";
import {isMcpProtectedHttpPath, mcpDatabaseHttpDenied} from "./mcpDatabaseHttp.js";
import {checkHttpDestination, fetchHttpDestination, lookupWithoutLoopback, type HttpNetworkAccess} from "./httpClientNetworkAccess.js";

export type HttpSendInput = {
	collectionId: string;
	environmentId: string | null;
	method: string;
	url: string;
	path?: HttpKvItem[];
	query: {key: string; value: string; enabled?: boolean}[];
	headers: {key: string; value: string; enabled?: boolean}[];
	formItems?: HttpFormItem[];
	bodyMode: HttpBodyMode;
	bodyText: string;
	authMode: HttpAuthMode;
	auth: HttpAuth;
	timeoutMs?: number;
	signal?: AbortSignal;
	mcp?: boolean;
	networkAccess?: HttpNetworkAccess;
	files?: {formItemId: string; filename: string; bytes: Buffer; contentType: string}[];
	preScript?: string;
	postScript?: string;
	preOps?: HttpOp[];
	postOps?: HttpOp[];
	assertions?: HttpAssertion[];
	requestId?: string;
	caseId?: string | null;
	skipProcessors?: boolean;
	/** Server-owned loop context; never accepted directly from HTTP payloads. */
	runtimeVars?: Record<string, string>;
	runtimeTempKeys?: Set<string>;
	onPrepared?: (request: HttpActualRequest, vars: Record<string, string>) => void;
	onPartialResult?: (result: Partial<HttpSendResult>) => void;
};

export type HttpActualRequest = {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: string;
};

export type HttpNestedSend = {
	actualRequest: HttpActualRequest;
	status: number;
	headers: Record<string, string>;
	body: string;
	durationMs: number;
	truncated: boolean;
};

export type HttpSendResult = {
	status: number;
	durationMs: number;
	headers: Record<string, string>;
	body: string;
	truncated: boolean;
	tests: {name: string; passed: boolean; error?: string}[];
	logs: string[];
	actualRequest: HttpActualRequest;
	preRequests: HttpNestedSend[];
	postRequests: HttpNestedSend[];
	mcpReadable?: boolean;
};

const MAX_BODY_BYTES = 1024 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
const MAX_CHAIN_DEPTH = 5;
const restrictedHttpAgent = new http.Agent({keepAlive: true, lookup: lookupWithoutLoopback});
const restrictedHttpsAgent = new https.Agent({keepAlive: true, lookup: lookupWithoutLoopback});

type ChainState = {
	depth: number;
	path: string[];
	vars: Record<string, string>;
	tests: HttpSendResult["tests"];
	logs: string[];
	originalVars: Record<string, string>;
	envKeys: Set<string>;
	collectionKeys: Set<string>;
	tempKeys: Set<string>;
	preRequests: HttpNestedSend[];
	postRequests: HttpNestedSend[];
	nestedPhase: "pre" | "post";
	access: {mcp: boolean; readable: boolean};
	networkAccess?: HttpNetworkAccess;
};

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw httpError(499, "请求已终止");
}

function isAbortError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const name = (err as {name?: string}).name;
	return name === "AbortError" || name === "TimeoutError";
}

function isEnabled(item: HttpKvItem): boolean {
	return item.enabled !== false && item.key !== "";
}

export function parseHttpUrl(raw: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw httpError(400, `无效的 URL ${raw}`);
	}
	const protocol = parsed.protocol.toLowerCase();
	if (protocol !== "http:" && protocol !== "https:") {
		throw httpError(400, `不支持的协议 ${protocol.replace(/:$/, "")}`);
	}
	return parsed;
}

function headerRecord(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	headers.forEach((value, key) => {
		out[key] = value;
	});
	return out;
}

export function applyAuth(headers: Headers, authMode: HttpAuthMode, auth: HttpAuth, vars: Record<string, string>): void {
	if (authMode === "custom") {
		const scheme = (auth.scheme ?? "").trim();
		if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(scheme)) {
			throw httpError(400, "自定义认证前缀不能为空，且只能包含合法的 HTTP 认证名称字符");
		}
		const token = mockThenInterpolate(auth.token ?? "", vars);
		if (!token.trim() || token === "[REDACTED]") throw httpError(400, "自定义认证 Token 为空或已脱敏，请填写密钥变量引用");
		setRequestHeader(headers, "authorization", `${scheme} ${token}`);
		return;
	}
	if (authMode === "bearer") {
		const token = mockThenInterpolate(auth.token ?? "", vars);
		setRequestHeader(headers, "authorization", `Bearer ${token}`);
		return;
	}
	if (authMode === "basic") {
		const username = mockThenInterpolate(auth.username ?? "", vars);
		const password = mockThenInterpolate(auth.password ?? "", vars);
		setRequestHeader(headers, "authorization", `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`);
	}
}

function capUtf8(text: string): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= MAX_BODY_BYTES) return text;
	return buf.subarray(0, MAX_BODY_BYTES).toString("utf8");
}

export function buildRequestBody(
	input: HttpSendInput,
	vars: Record<string, string>,
	headers: Headers,
	method: string,
	prepared = false
): BodyInit | undefined {
	if (method === "HEAD") return undefined;
	if (input.bodyMode === "none") return undefined;
	if (input.bodyMode === "multipart") {
		const formItems = input.formItems ?? [];
		const files = input.files ?? [];
		let total = 0;
		const form = new FormData();
		for (const item of formItems) {
			if (!isEnabled(item)) continue;
			if (item.kind === "file") {
				const file = files.find((f) => f.formItemId === item.id);
				if (!file) throw httpError(400, `form-data 字段 ${item.key} 未选择文件`);
				total += file.bytes.length;
				if (total > MAX_BODY_BYTES) throw httpError(400, "请求体超过 1GB 限制");
				const blob = new Blob([new Uint8Array(file.bytes)], {type: file.contentType});
				form.append(item.key, blob, file.filename);
			} else {
				const value = prepared ? item.value : mockThenInterpolate(item.value, vars);
				total += Buffer.byteLength(value, "utf8");
				if (total > MAX_BODY_BYTES) throw httpError(400, "请求体超过 1GB 限制");
				form.append(item.key, value);
			}
		}
		return form;
	}
	if (input.bodyMode === "urlencoded") {
		if (!headers.has("content-type")) {
			headers.set("content-type", "application/x-www-form-urlencoded");
		}
		const params = new URLSearchParams();
		for (const item of input.formItems ?? []) {
			if (!isEnabled(item)) continue;
			if (item.kind === "file") {
				throw httpError(400, `urlencoded 不支持文件字段 ${item.key}`);
			}
			params.append(item.key, prepared ? item.value : mockThenInterpolate(item.value, vars));
		}
		return capUtf8(params.toString());
	}
	const text = capUtf8(prepared ? input.bodyText : input.bodyMode === "json" && hasJsonVariables(vars)
		? interpolateJsonTemplate(input.bodyText, vars, applyLoopMock)
		: mockThenInterpolate(input.bodyText, vars));
	if (input.bodyMode === "json" && !headers.has("content-type")) {
		headers.set("content-type", "application/json");
	}
	return text;
}

function actualBodyText(body: BodyInit | undefined, input: HttpSendInput): string {
	if (body == null) return "";
	if (typeof body === "string") return body;
	if (input.bodyMode === "multipart") {
		const files = input.files ?? [];
		if (!files.length) return "[multipart]";
		return files.map((f) => `${f.formItemId}=${f.filename} (${f.bytes.length} bytes)`).join("\n");
	}
	return "[binary]";
}

function snapshotActualRequest(
	method: string,
	url: string,
	headers: Headers,
	body: BodyInit | undefined,
	input: HttpSendInput
): HttpActualRequest {
	return {
		method,
		url,
		headers: headerRecord(headers),
		body: actualBodyText(body, input)
	};
}

export function isRedirectStatus(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export function methodAfterRedirect(status: number, method: string): string {
	if (status === 303) return "GET";
	if ((status === 301 || status === 302) && method !== "GET" && method !== "HEAD") return "GET";
	return method;
}

export async function readLimitedBody(res: Response, maxBytes = MAX_BODY_BYTES): Promise<{body: string; truncated: boolean}> {
	if (!res.body) return {body: "", truncated: false};
	const reader = res.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	let truncated = false;
	for (;;) {
		const {done, value} = await reader.read();
		if (done) break;
		if (!value?.length) continue;
		if (total + value.length > maxBytes) {
			chunks.push(Buffer.from(value.subarray(0, maxBytes - total)));
			truncated = true;
			await reader.cancel();
			break;
		}
		chunks.push(Buffer.from(value));
		total += value.length;
	}
	return {body: Buffer.concat(chunks).toString("utf8"), truncated};
}

function networkMessage(err: unknown): string {
	if (err instanceof Error) {
		const cause = (err as {cause?: unknown}).cause;
		if (cause instanceof Error && cause.message) return cause.message;
		return err.message || "网络请求失败";
	}
	return String(err);
}

function headersToNode(headers: Headers): http.OutgoingHttpHeaders {
	const out: http.OutgoingHttpHeaders = {};
	headers.forEach((value, key) => {
		out[key] = value;
	});
	return out;
}

function incomingToResponse(res: http.IncomingMessage): Response {
	const headers = new Headers();
	for (const [key, value] of Object.entries(res.headers)) {
		if (value == null || key === "set-cookie") continue;
		headers.set(key, Array.isArray(value) ? value.join(", ") : value);
	}
	const cookies = res.headers["set-cookie"];
	if (cookies) {
		for (const cookie of cookies) headers.append("set-cookie", cookie);
	}
	return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
		status: res.statusCode ?? 0,
		statusText: res.statusMessage,
		headers
	});
}

function requestGetWithBody(
	url: URL,
	method: string,
	headers: Headers,
	body: string,
	signal: AbortSignal,
	access?: HttpNetworkAccess
): Promise<Response> {
	return new Promise((resolve, reject) => {
		const lib = url.protocol === "https:" ? https : http;
		const nodeHeaders = headersToNode(headers);
		const buf = Buffer.from(body, "utf8");
		nodeHeaders["content-length"] = buf.length;
		const req = lib.request(url, {
			method, headers: nodeHeaders,
			agent: access === "deny-loopback" ? (lib === https ? restrictedHttpsAgent : restrictedHttpAgent) : undefined
		}, (res) => {
			resolve(incomingToResponse(res));
		});
		const onAbort = () => {
			req.destroy(Object.assign(new Error("请求已终止"), {name: "AbortError"}));
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, {once: true});
		req.on("error", reject);
		req.write(buf);
		req.end();
	});
}

async function dispatchRequest(
	url: URL,
	method: string,
	headers: Headers,
	body: BodyInit | undefined,
	signal?: AbortSignal,
	access?: HttpNetworkAccess
): Promise<Response> {
	if (method === "GET" && typeof body === "string" && body.length > 0) {
		checkHttpDestination(url, access);
		return requestGetWithBody(url, method, headers, body, signal ?? new AbortController().signal, access);
	}
	return fetchHttpDestination(url, {
		method,
		headers,
		body: method === "GET" || method === "HEAD" ? undefined : body,
		signal
	}, access);
}

function persistScriptEnvVars(
	environmentId: string | null,
	original: Record<string, string>,
	next: Record<string, string>,
	excluded?: Set<string>
): void {
	if (!environmentId) return;
	for (const row of readEnvVarRecords(environmentId)) {
		if (excluded?.has(row.key)) continue;
		if (!(row.key in next)) continue;
		if (next[row.key] === original[row.key]) continue;
		try {
			putEnvVar({
				environmentId,
				key: row.key,
				value: next[row.key],
				isSecret: true
			});
		} catch {
			continue;
		}
	}
}

function chainKey(requestId?: string, caseId?: string | null): string | null {
	if (!requestId) return null;
	return `${requestId}::${caseId ?? ""}`;
}

function wrapPm(result: HttpSendResult): PmResponse {
	return {
		code: result.status,
		json: () => JSON.parse(result.body),
		text: () => result.body,
		headers: result.headers
	};
}

function headersFromUnknown(raw: unknown): HttpKvItem[] {
	if (!raw || typeof raw !== "object") return [];
	if (Array.isArray(raw)) {
		return raw
			.filter((row) => row && typeof row === "object")
			.map((row) => {
				const item = row as {key?: unknown; value?: unknown; enabled?: boolean};
				return {key: String(item.key ?? ""), value: String(item.value ?? ""), enabled: item.enabled};
			});
	}
	return Object.entries(raw as Record<string, unknown>).map(([key, value]) => ({
		key,
		value: String(value ?? ""),
		enabled: true
	}));
}

export function inputFromSaved(
	requestId: string,
	caseId: string | null | undefined,
	environmentId: string | null
): HttpSendInput {
	const req = getRequest(requestId);
	const inherited = resolveRequestInherit(requestId, caseId ?? null);
	if (caseId) {
		const cse = getRequestCase(caseId);
		if (cse.requestId !== requestId) throw httpError(400, "用例不属于该请求");
		return {
			collectionId: req.collectionId,
			environmentId,
			method: req.method,
			url: req.url,
			path: cse.path,
			query: cse.query,
			headers: inherited.headers,
			formItems: cse.formItems,
			bodyMode: cse.bodyMode,
			bodyText: cse.bodyText,
			authMode: cse.authMode,
			auth: cse.auth,
			timeoutMs: cse.timeoutMs,
			preOps: inherited.preOps,
			postOps: inherited.postOps,
			assertions: [...req.assertions, ...cse.assertions],
			requestId,
			caseId
		};
	}
	return {
		collectionId: req.collectionId,
		environmentId,
		method: req.method,
		url: req.url,
		path: req.path,
		query: req.query,
		headers: inherited.headers,
		formItems: req.formItems,
		bodyMode: req.bodyMode,
		bodyText: req.bodyText,
		authMode: req.authMode,
		auth: req.auth,
		timeoutMs: req.timeoutMs,
		preOps: inherited.preOps,
		postOps: inherited.postOps,
		assertions: req.assertions,
		preScript: req.preScript,
		postScript: req.postScript,
		requestId,
		caseId: null
	};
}

function mergeCollectionVars(collectionId: string, environmentId: string | null, vars: Record<string, string>): void {
	const merged = resolveMergedVars(collectionId, environmentId);
	for (const [key, value] of Object.entries(merged)) {
		if (!(key in vars)) vars[key] = value;
	}
}

function sendTemplateTexts(input: HttpSendInput): string[] {
	return [
		input.url,
		input.bodyText,
		input.auth.token ?? "",
		input.auth.username ?? "",
		input.auth.password ?? "",
		...(input.path ?? []).flatMap((p) => [p.key, p.value]),
		...input.query.flatMap((q) => [q.key, q.value]),
		...input.headers.flatMap((h) => [h.key, h.value]),
		...(input.formItems ?? []).flatMap((f) => [f.key, f.value]),
		JSON.stringify(input.preOps ?? []),
		JSON.stringify(input.postOps ?? []),
		input.preScript ?? "",
		input.postScript ?? ""
	];
}

export async function sendHttp(input: HttpSendInput, chain?: ChainState): Promise<HttpSendResult> {
	const environmentId = input.runtimeVars || chain ? input.environmentId : input.environmentId || getActiveEnvironmentId();
	if (environmentId !== input.environmentId) {
		input = {...input, environmentId};
	}
	if (!input.environmentId && !input.runtimeVars && !chain) {
		const used = referencedEnvVarNames(input.collectionId, sendTemplateTexts(input));
		if (used.length) {
			throw httpError(400, `未选择环境，但请求引用了环境变量 ${used.join("、")}`);
		}
	}
	const vars = chain?.vars ?? input.runtimeVars ?? resolveMergedVars(input.collectionId, input.environmentId);
	const envKeys =
		chain?.envKeys ??
		new Set(
			input.environmentId
				? readEnvVarRecords(input.environmentId).map((row) => row.key)
				: []
		);
	const collectionKeys =
		chain?.collectionKeys ??
		new Set(readCollectionVarRecords(input.collectionId).map((row) => row.key));
	const tempKeys = chain?.tempKeys ?? input.runtimeTempKeys ?? new Set<string>();
	const state: ChainState = chain ?? {
		depth: 0,
		path: [],
		vars,
		tests: [],
		logs: [],
		originalVars: {...vars},
		envKeys,
		collectionKeys,
		tempKeys,
		preRequests: [],
		postRequests: [],
		nestedPhase: "pre",
		access: {mcp: input.mcp === true, readable: true},
		networkAccess: input.networkAccess
	};
	if (state.depth >= MAX_CHAIN_DEPTH) {
		throw httpError(400, "链路深度超过 5");
	}
	const key = chainKey(input.requestId, input.caseId);
	if (key) {
		if (state.path.includes(key)) throw httpError(400, "请求链路存在循环");
		state.path.push(key);
	}
	try {
		return await executeSend(input, state);
	} finally {
		if (key) state.path.pop();
	}
}

async function executeSend(input: HttpSendInput, state: ChainState): Promise<HttpSendResult> {
	throwIfAborted(input.signal);
	const started = Date.now();
	let method = (input.method || "GET").toUpperCase();
	let urlStr = input.url;
	let headerMap: Record<string, string> = {};
	for (const h of input.headers) {
		if (!isEnabled(h)) continue;
		headerMap[h.key] = h.value;
	}

	const sendNested = (next: HttpSendInput): Promise<HttpSendResult> =>
		sendHttp({...next, signal: input.signal, ...(input.runtimeVars ? {runtimeVars: state.vars, runtimeTempKeys: state.tempKeys} : {})}, {...state, depth: state.depth + 1});

	const sendSaved = async (requestId: string, caseId?: string | null) => {
		mergeCollectionVars(
			getRequest(requestId).collectionId,
			input.environmentId,
			state.vars
		);
		const nested = await sendNested(inputFromSaved(requestId, caseId, input.environmentId));
		return {
			status: nested.status,
			headers: nested.headers,
			body: nested.body,
			durationMs: nested.durationMs
		};
	};

	const sendRequest: PmSendRequestFn = async (arg: unknown) => {
		if (typeof arg === "string") {
			return wrapPm(await sendNested(inputFromSaved(arg, null, input.environmentId)));
		}
		if (!arg || typeof arg !== "object") {
			throw httpError(400, "pm.sendRequest 参数无效");
		}
		const obj = arg as Record<string, unknown>;
		if (typeof obj.requestId === "string") {
			return wrapPm(
				await sendNested(
					inputFromSaved(obj.requestId, (obj.caseId as string | null) ?? null, input.environmentId)
				)
			);
		}
		if (typeof obj.url !== "string") throw httpError(400, "pm.sendRequest 缺少 url");
		const {pathUrl, query} = splitUrlQuery(obj.url);
		return wrapPm(
			await sendNested({
				collectionId: input.collectionId,
				environmentId: input.environmentId,
				method: String(obj.method || "GET"),
				url: pathUrl,
				query,
				headers: headersFromUnknown(obj.headers ?? obj.header),
				bodyMode: (typeof obj.bodyMode === "string" ? obj.bodyMode : obj.body ? "raw" : "none") as HttpBodyMode,
				bodyText: obj.body != null ? String(obj.body) : "",
				authMode: "none",
				auth: {},
				timeoutMs: input.timeoutMs,
				skipProcessors: true
			})
		);
	};

	const runtime: OpsRuntime = {
		resolveBody: vars => prepareScriptBody(input, vars),
		headerItems: input.headers.filter(h => h.key).map(h => ({key: h.key, value: h.value, disabled: h.enabled === false})),
		vars: state.vars,
		url: urlStr,
		headers: headerMap,
		method,
		collectionId: input.collectionId,
		environmentId: input.environmentId,
		envKeys: state.envKeys,
		collectionKeys: state.collectionKeys,
		tempKeys: state.tempKeys,
		logs: state.logs,
		tests: state.tests,
		sendRequest,
		sendSaved,
		signal: input.signal
	};
	input.onPartialResult?.({tests: state.tests, logs: state.logs, preRequests: state.preRequests, postRequests: state.postRequests});

	if (state.depth === 0) state.nestedPhase = "pre";
	if (!input.skipProcessors) {
		await runOps(resolveOps(input.preOps, input.preScript), runtime);
		urlStr = runtime.url;
		headerMap = runtime.headers;
		method = runtime.method;
	}
	if (state.depth === 0) state.nestedPhase = "post";

	urlStr = mockThenInterpolate(urlStr, state.vars);
	const pathRows = (input.path ?? []).map((p) => ({
		...p,
		value: input.runtimeVars ? encodeURIComponent(mockThenInterpolate(p.value, state.vars)) : mockThenInterpolate(p.value, state.vars)
	}));
	const {pathUrl} = splitUrlQuery(urlStr);
	urlStr = applyPathParams(pathUrl, pathRows);
	const target = parseHttpUrl(urlStr);
	target.search = "";
	for (const q of input.query) {
		if (!isEnabled(q)) continue;
		target.searchParams.append(mockThenInterpolate(q.key, state.vars), mockThenInterpolate(q.value, state.vars));
	}
	urlStr = target.toString();

	const headers = new Headers();
	for (const [key, value] of Object.entries(headerMap)) {
		if (!key) continue;
		setRequestHeader(headers, mockThenInterpolate(key, state.vars), mockThenInterpolate(value, state.vars));
	}
	applyAuth(headers, input.authMode, input.auth, state.vars);
	if (input.environmentId) {
		applyStoredCookies(input.environmentId, urlStr, headers);
	}
	const logMethod = method;
	const logUrl = urlStr;
	// Freeze resolved bytes before signing/sending; do not render script output a second time.
	runtime.body = method === "HEAD" ? {mode: "none"} : runtime.body ?? prepareScriptBody(input, state.vars);
	input = {...input, ...applyScriptBody(input, runtime.body)};
	let body = buildRequestBody(input, state.vars, headers, method, true);
	const actualRequest = snapshotActualRequest(logMethod, logUrl, headers, body, input);
	let snapshotAuth: HttpAuth | undefined;
	if (input.authMode === "custom") {
		const scheme = input.auth.scheme!.trim();
		// Hide credentials in previews and history; retain only a variable reference for replay.
		actualRequest.headers.authorization = `${scheme} [REDACTED]`;
		const tokenRef = input.auth.token ?? "";
		snapshotAuth = {scheme, token: isAuthTokenReference(tokenRef) ? tokenRef : "[REDACTED]"};
	}
	input.onPrepared?.(actualRequest, state.vars);
	input.onPartialResult?.({actualRequest});

	try {
		for (let redirects = 0; ; ) {
			throwIfAborted(input.signal);
			const destination = parseHttpUrl(urlStr);
			if (isMcpProtectedHttpPath(destination.pathname)) {
				state.access.readable = false;
				if (state.access.mcp) throw httpError(403, mcpDatabaseHttpDenied);
			}
			const res = await dispatchRequest(destination, method, headers, body, input.signal, state.networkAccess);
			const loc = res.headers.get("location");
			if (loc && isRedirectStatus(res.status) && redirects < MAX_REDIRECTS) {
				if (input.environmentId) {
					storeSetCookie(input.environmentId, urlStr, res.headers.getSetCookie());
				}
				const nextUrl = new URL(loc, urlStr).href;
				const prevHost = new URL(urlStr).hostname;
				const nextHost = new URL(nextUrl).hostname;
				urlStr = nextUrl;
				method = methodAfterRedirect(res.status, method);
				if (method === "GET" || method === "HEAD") {
					body = undefined;
					headers.delete("content-type");
					headers.delete("content-length");
				}
				if (prevHost.toLowerCase() !== nextHost.toLowerCase()) {
					headers.delete("cookie");
					headers.delete("authorization");
					if (input.environmentId) {
						applyStoredCookies(input.environmentId, urlStr, headers);
					}
				}
				redirects += 1;
				if (res.body) await res.body.cancel();
				continue;
			}
			const limited = await readLimitedBody(res);
			const durationMs = Date.now() - started;
			const snap = {
				status: res.status,
				headers: headerRecord(res.headers),
				body: limited.body,
				durationMs
			};
			input.onPartialResult?.({status: res.status, headers: snap.headers, body: limited.body, durationMs, truncated: limited.truncated});
			if (state.depth > 0) {
				const nested: HttpNestedSend = {
					actualRequest,
					status: res.status,
					headers: snap.headers,
					body: limited.body,
					durationMs,
					truncated: limited.truncated
				};
				if (state.nestedPhase === "pre") state.preRequests.push(nested);
				else state.postRequests.push(nested);
			}
			if (!input.skipProcessors) {
				try {
					runtime.lastResponse = snap;
					await runOps(resolveOps(input.postOps, input.postScript), runtime, snap);
					if (!runtime.stopAll) {
						await runAssertions(input.assertions ?? [], runtime, snap);
					}
				} catch (postErr) {
					if (input.signal?.aborted) throw postErr;
					if (input.runtimeVars && (postErr as {variableError?: boolean}).variableError) throw postErr;
					const msg = postErr instanceof Error ? postErr.message : String(postErr);
					if (/循环|深度|判断块/.test(msg)) throw postErr;
					state.logs.push(msg);
					if (input.runtimeVars) state.tests.push({name: "后置处理", passed: false, error: msg});
				}
			}
			persistScriptEnvVars(input.environmentId, state.originalVars, state.vars, input.runtimeVars ? state.tempKeys : undefined);
			if (input.environmentId) {
				storeSetCookie(input.environmentId, urlStr, res.headers.getSetCookie());
			}
			const result: HttpSendResult = {
				status: res.status,
				durationMs,
				headers: snap.headers,
				body: limited.body,
				truncated: limited.truncated,
				tests: state.tests,
				logs: state.logs,
				actualRequest,
				preRequests: state.preRequests,
				postRequests: state.postRequests,
				mcpReadable: state.access.readable
			};
			appendSendLog({
				method: logMethod,
				url: logUrl,
				status: res.status,
				durationMs,
				snapshot: {
					collectionId: input.collectionId,
					method: actualRequest.method,
					url: actualRequest.url,
					headers: actualRequest.headers,
					body: actualRequest.body,
					bodyMode: input.bodyMode,
					...(snapshotAuth ? {authMode: input.authMode, auth: snapshotAuth} : {})
				},
				source: state.depth === 0 && input.requestId
					? {requestId: input.requestId, caseId: input.caseId ?? null, response: result}
					: undefined
			});
			return result;
		}
	} catch (err) {
		if (input.signal?.aborted || isAbortError(err)) throw httpError(499, "请求已终止");
		if (err && typeof err === "object" && "statusCode" in err) throw err;
		throw httpError(502, networkMessage(err));
	}
}

export function snapshotFromLogOrThrow(snapshot: HttpSendSnapshot | null): HttpSendSnapshot {
	if (!snapshot) throw httpError(400, "旧记录没有快照，无法回放");
	return snapshot;
}

function formItemsFromUrlEncodedBody(text: string): HttpFormItem[] {
	if (!text) return [];
	const params = new URLSearchParams(text);
	const out: HttpFormItem[] = [];
	for (const [key, value] of params.entries()) {
		out.push({id: `snap-${out.length}`, key, value, enabled: true, kind: "text"});
	}
	return out;
}

export async function sendSnapshot(
	snap: HttpSendSnapshot,
	environmentId: string | null,
	signal?: AbortSignal,
	networkAccess?: HttpNetworkAccess
): Promise<HttpSendResult> {
	if (snap.authMode !== "custom" && Object.entries(snap.headers).some(([key, value]) => key.toLowerCase() === "authorization" && value.includes("[REDACTED]"))) {
		throw httpError(400, "此记录的认证密钥已脱敏，请打开原请求并使用密钥变量重新发送");
	}
	// Drop Cookie from the logged actual request so sendHttp can re-apply once.
	const headers = Object.entries(snap.headers)
		.filter(([key]) => key.toLowerCase() !== "cookie" && !(snap.authMode === "custom" && key.toLowerCase() === "authorization"))
		.map(([key, value]) => ({
			key,
			value,
			enabled: true
		}));
	const formItems = snap.bodyMode === "urlencoded" ? formItemsFromUrlEncodedBody(snap.body) : [];
	const {pathUrl, query} = splitUrlQuery(snap.url);
	return sendHttp({
		collectionId: snap.collectionId,
		environmentId,
		method: snap.method as HttpMethod,
		url: pathUrl,
		query,
		headers,
		formItems,
		bodyMode: snap.bodyMode === "multipart" ? "none" : snap.bodyMode,
		bodyText: snap.body,
		authMode: snap.authMode ?? "none",
		auth: snap.auth ?? {},
		timeoutMs: 30000,
		signal,
		networkAccess
	});
}
