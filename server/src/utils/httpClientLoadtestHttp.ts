import http from "node:http";
import https from "node:https";
import {Readable} from "node:stream";
import type {MemoryCookieJar} from "./httpClientLoadtestContext.js";
import {checkHttpDestination, lookupWithoutLoopback, type HttpNetworkAccess} from "./httpClientNetworkAccess.js";
import {
	isRedirectStatus,
	MAX_REDIRECTS,
	methodAfterRedirect,
	parseHttpUrl,
	readLimitedBody
} from "./httpClientSend.js";

export type LiteHttpResult = {
	status: number;
	headers: Record<string, string>;
	body: string;
	durationMs: number;
	truncated: boolean;
	url: string;
};

export function createKeepAliveDispatcher(maxSockets: number, networkAccess?: HttpNetworkAccess): {
	dispatch: (
		url: string,
		method: string,
		headers: Headers,
		body: BodyInit | undefined,
		signal?: AbortSignal
	) => Promise<Response>;
	close: () => void;
} {
	const agentOptions = {keepAlive: true, maxSockets,
		lookup: networkAccess === "deny-loopback" ? lookupWithoutLoopback : undefined};
	const httpAgent = new http.Agent(agentOptions);
	const httpsAgent = new https.Agent(agentOptions);

	const dispatch = async (
		url: string,
		method: string,
		headers: Headers,
		body: BodyInit | undefined,
		signal?: AbortSignal
	): Promise<Response> => {
		const destination = parseHttpUrl(url);
		checkHttpDestination(destination, networkAccess);
		const buf = await serializeBody(body, headers);
		return nodeDispatch(destination, method, headers, buf, signal, httpAgent, httpsAgent);
	};

	return {
		dispatch,
		close: () => {
			httpAgent.destroy();
			httpsAgent.destroy();
		}
	};
}

export async function executeLiteHttp(opts: {
	url: string;
	method: string;
	headers: Headers;
	body: BodyInit | undefined;
	timeoutMs: number;
	signal?: AbortSignal;
	dispatch: ReturnType<typeof createKeepAliveDispatcher>["dispatch"];
	cookies: MemoryCookieJar;
}): Promise<LiteHttpResult> {
	const started = Date.now();
	let method = opts.method;
	let urlStr = opts.url;
	let body = opts.body;
	const headers = new Headers(opts.headers);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), Math.max(1, opts.timeoutMs));
	const onAbort = () => controller.abort();
	if (opts.signal) {
		if (opts.signal.aborted) controller.abort();
		else opts.signal.addEventListener("abort", onAbort);
	}
	const signal = controller.signal;
	try {
		parseHttpUrl(urlStr);
		opts.cookies.apply(urlStr, headers);

		for (let redirects = 0; ; ) {
			parseHttpUrl(urlStr);
			const res = await opts.dispatch(urlStr, method, headers, body, signal);
			const loc = res.headers.get("location");
			if (loc && isRedirectStatus(res.status) && redirects < MAX_REDIRECTS) {
				opts.cookies.store(urlStr, res.headers.getSetCookie());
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
					opts.cookies.apply(urlStr, headers);
				}
				redirects += 1;
				if (res.body) await res.body.cancel();
				continue;
			}
			const limited = await readLimitedBody(res);
			opts.cookies.store(urlStr, res.headers.getSetCookie());
			return {
				status: res.status,
				headers: headerRecord(res.headers),
				body: limited.body,
				durationMs: Date.now() - started,
				truncated: limited.truncated,
				url: urlStr
			};
		}
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
	}
}

function headerRecord(headers: Headers): Record<string, string> {
	const out: Record<string, string> = {};
	headers.forEach((value, key) => {
		out[key] = value;
	});
	return out;
}

function headersToNode(headers: Headers): http.OutgoingHttpHeaders {
	const out: http.OutgoingHttpHeaders = {};
	headers.forEach((value, key) => {
		out[key] = value;
	});
	return out;
}

function clampHttpStatus(code: number | undefined): number {
	let status = code ?? 502;
	if (!Number.isFinite(status)) status = 502;
	if (status < 200) return 200;
	if (status > 599) return 599;
	return status;
}

function drainIncoming(res: http.IncomingMessage): Promise<void> {
	return new Promise((resolve) => {
		if (res.readableEnded || res.destroyed) {
			resolve();
			return;
		}
		res.resume();
		res.once("end", () => resolve());
		res.once("error", () => resolve());
	});
}

async function incomingToResponse(res: http.IncomingMessage): Promise<Response> {
	const headers = new Headers();
	for (const [key, value] of Object.entries(res.headers)) {
		if (value == null || key === "set-cookie") continue;
		headers.set(key, Array.isArray(value) ? value.join(", ") : value);
	}
	const cookies = res.headers["set-cookie"];
	if (cookies) {
		for (const cookie of cookies) headers.append("set-cookie", cookie);
	}
	const status = clampHttpStatus(res.statusCode);
	const init = {status, statusText: res.statusMessage ?? "", headers};
	if (status === 204 || status === 205 || status === 304) {
		await drainIncoming(res);
		return new Response(null, init);
	}
	return new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, init);
}

async function serializeBody(body: BodyInit | undefined, headers: Headers): Promise<Buffer | undefined> {
	if (body == null) return undefined;
	if (typeof body === "string") return Buffer.from(body, "utf8");
	if (body instanceof Uint8Array) return Buffer.from(body);
	if (body instanceof ArrayBuffer) return Buffer.from(body);
	if (ArrayBuffer.isView(body)) {
		return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	}
	if (body instanceof URLSearchParams) {
		if (!headers.has("content-type")) {
			headers.set("content-type", "application/x-www-form-urlencoded");
		}
		return Buffer.from(body.toString(), "utf8");
	}
	const req = new Request("http://lite-http.local/", {method: "POST", body});
	const contentType = req.headers.get("content-type");
	if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
	return Buffer.from(await req.arrayBuffer());
}

function nodeDispatch(
	url: URL,
	method: string,
	headers: Headers,
	body: Buffer | undefined,
	signal: AbortSignal | undefined,
	httpAgent: http.Agent,
	httpsAgent: https.Agent
): Promise<Response> {
	return new Promise((resolve, reject) => {
		const isHttps = url.protocol === "https:";
		const lib = isHttps ? https : http;
		const agent = isHttps ? httpsAgent : httpAgent;
		const nodeHeaders = headersToNode(headers);
		if (body) nodeHeaders["content-length"] = body.length;
		const req = lib.request(url, {method, headers: nodeHeaders, agent, signal}, (res) => {
			void incomingToResponse(res).then(resolve, reject);
		});
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}
