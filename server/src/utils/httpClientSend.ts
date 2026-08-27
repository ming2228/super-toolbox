import {applyStoredCookies, storeSetCookie} from "./httpClientCookie.js";
import {interpolateTemplates, resolveMergedVars} from "./httpClientVars.js";
import {runHttpScript} from "./httpClientScript.js";
import {appendSendLog, putEnvVar, readEnvVarRecords} from "./httpClientStore.js";
import type {HttpAuth, HttpAuthMode, HttpBodyMode, HttpKvItem} from "./httpClientTypes.js";
import {requireVaultUnlocked} from "./vaultService.js";

export type HttpSendInput = {
	collectionId: string;
	environmentId: string | null;
	method: string;
	url: string;
	query: {key: string; value: string; enabled?: boolean}[];
	headers: {key: string; value: string; enabled?: boolean}[];
	bodyMode: HttpBodyMode;
	bodyText: string;
	authMode: HttpAuthMode;
	auth: {token?: string; username?: string; password?: string};
	timeoutMs: number;
	files?: {field: string; filename: string; bytes: Buffer; contentType: string}[];
	preScript?: string;
	postScript?: string;
};

export type HttpSendResult = {
	status: number;
	durationMs: number;
	headers: Record<string, string>;
	body: string;
	truncated: boolean;
	tests: {name: string; passed: boolean; error?: string}[];
	logs: string[];
};

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 120000;

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function clampTimeoutMs(timeoutMs: number): number {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return DEFAULT_TIMEOUT_MS;
	return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(timeoutMs)));
}

function isEnabled(item: HttpKvItem): boolean {
	return item.enabled !== false && item.key !== "";
}

function parseHttpUrl(raw: string): URL {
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

function applyAuth(headers: Headers, authMode: HttpAuthMode, auth: HttpAuth, vars: Record<string, string>): void {
	if (authMode === "bearer") {
		const token = interpolateTemplates(auth.token ?? "", vars);
		headers.set("authorization", `Bearer ${token}`);
		return;
	}
	if (authMode === "basic") {
		const username = interpolateTemplates(auth.username ?? "", vars);
		const password = interpolateTemplates(auth.password ?? "", vars);
		headers.set("authorization", `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`);
	}
}

function capUtf8(text: string): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= MAX_BODY_BYTES) return text;
	return buf.subarray(0, MAX_BODY_BYTES).toString("utf8");
}

function buildRequestBody(
	input: HttpSendInput,
	vars: Record<string, string>,
	headers: Headers,
	method: string
): BodyInit | undefined {
	if (method === "GET" || method === "HEAD") return undefined;
	if (input.bodyMode === "none") return undefined;
	if (input.bodyMode === "multipart") {
		const files = input.files ?? [];
		let total = Buffer.byteLength(interpolateTemplates(input.bodyText, vars), "utf8");
		for (const f of files) {
			total += f.bytes.length;
		}
		if (total > MAX_BODY_BYTES) {
			throw httpError(400, "请求体超过 10MB 限制");
		}
		const form = new FormData();
		for (const f of files) {
			const blob = new Blob([new Uint8Array(f.bytes)], {type: f.contentType});
			form.append(f.field, blob, f.filename);
		}
		return form;
	}
	const text = capUtf8(interpolateTemplates(input.bodyText, vars));
	if (input.bodyMode === "json" && !headers.has("content-type")) {
		headers.set("content-type", "application/json");
	} else if (input.bodyMode === "urlencoded" && !headers.has("content-type")) {
		headers.set("content-type", "application/x-www-form-urlencoded");
	}
	return text;
}

function isRedirectStatus(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function methodAfterRedirect(status: number, method: string): string {
	if (status === 303) return "GET";
	if ((status === 301 || status === 302) && method !== "GET" && method !== "HEAD") return "GET";
	return method;
}

async function readLimitedBody(res: Response): Promise<{body: string; truncated: boolean}> {
	if (!res.body) return {body: "", truncated: false};
	const reader = res.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	let truncated = false;
	for (;;) {
		const {done, value} = await reader.read();
		if (done) break;
		if (!value?.length) continue;
		if (total + value.length > MAX_BODY_BYTES) {
			chunks.push(Buffer.from(value.subarray(0, MAX_BODY_BYTES - total)));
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

function remainingSignal(deadline: number): AbortSignal {
	const left = deadline - Date.now();
	if (left <= 0) throw httpError(502, "请求超时");
	return AbortSignal.timeout(left);
}

function persistScriptEnvVars(
	environmentId: string | null,
	original: Record<string, string>,
	next: Record<string, string>
): void {
	if (!environmentId) return;
	for (const row of readEnvVarRecords(environmentId)) {
		if (!(row.key in next)) continue;
		if (next[row.key] === original[row.key]) continue;
		if (row.isSecret) {
			try {
				requireVaultUnlocked();
			} catch {
				continue;
			}
		}
		putEnvVar({
			environmentId,
			key: row.key,
			value: next[row.key],
			isSecret: row.isSecret
		});
	}
}

export async function sendHttp(input: HttpSendInput): Promise<HttpSendResult> {
	const started = Date.now();
	let vars = resolveMergedVars(input.collectionId, input.environmentId);
	const originalVars = {...vars};
	const timeoutMs = clampTimeoutMs(input.timeoutMs);
	let method = (input.method || "GET").toUpperCase();
	let urlStr = input.url;
	let headerMap: Record<string, string> = {};
	for (const h of input.headers) {
		if (!isEnabled(h)) continue;
		headerMap[h.key] = h.value;
	}
	const tests: HttpSendResult["tests"] = [];
	const logs: string[] = [];

	if (input.preScript) {
		const pre = runHttpScript("pre", input.preScript, {
			vars,
			url: urlStr,
			headers: headerMap,
			method
		});
		vars = pre.vars;
		urlStr = pre.url;
		headerMap = pre.headers;
		tests.push(...pre.tests);
		logs.push(...pre.logs);
	}

	urlStr = interpolateTemplates(urlStr, vars);
	const target = parseHttpUrl(urlStr);
	for (const q of input.query) {
		if (!isEnabled(q)) continue;
		target.searchParams.append(interpolateTemplates(q.key, vars), interpolateTemplates(q.value, vars));
	}
	urlStr = target.toString();

	const headers = new Headers();
	for (const [key, value] of Object.entries(headerMap)) {
		if (!key) continue;
		headers.set(interpolateTemplates(key, vars), interpolateTemplates(value, vars));
	}
	applyAuth(headers, input.authMode, input.auth, vars);
	if (input.environmentId) {
		applyStoredCookies(input.environmentId, urlStr, headers);
	}
	const logMethod = method;
	const logUrl = urlStr;
	let body = buildRequestBody(input, vars, headers, method);
	const deadline = Date.now() + timeoutMs;

	try {
		for (let redirects = 0; ; ) {
			parseHttpUrl(urlStr);
			const res = await fetch(urlStr, {
				method,
				headers,
				body: method === "GET" || method === "HEAD" ? undefined : body,
				redirect: "manual",
				signal: remainingSignal(deadline)
			});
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
			if (input.postScript) {
				try {
					const post = runHttpScript("post", input.postScript, {
						vars,
						url: urlStr,
						headers: headerMap,
						method,
						response: {status: res.status, body: limited.body}
					});
					vars = post.vars;
					tests.push(...post.tests);
					logs.push(...post.logs);
				} catch (postErr) {
					logs.push(postErr instanceof Error ? postErr.message : String(postErr));
				}
			}
			persistScriptEnvVars(input.environmentId, originalVars, vars);
			if (input.environmentId) {
				storeSetCookie(input.environmentId, urlStr, res.headers.getSetCookie());
			}
			const durationMs = Date.now() - started;
			appendSendLog({method: logMethod, url: logUrl, status: res.status, durationMs});
			return {
				status: res.status,
				durationMs,
				headers: headerRecord(res.headers),
				body: limited.body,
				truncated: limited.truncated,
				tests,
				logs
			};
		}
	} catch (err) {
		if (err && typeof err === "object" && "statusCode" in err) throw err;
		throw httpError(502, networkMessage(err));
	}
}
