import {credentialKey, readCredential} from "./sessionStore.ts";

// Only an HTTP(S) origin is allowed. Reject credentials, paths, URL escapes and
// abbreviated numeric hosts before URL() can silently rewrite them.
const originPattern = /^https?:\/\/(\[[a-f\d:.]+\]|[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*)(?::\d{1,5})?\/?$/i;

export function normalizeServer(input: string): string {
	const host = originPattern.exec(input)?.[1];
	if (!host || /\s/.test(input)) return "";
	try {
		const url = new URL(input);
		if (url.port === "0" || (!host.startsWith("[") && url.hostname !== host.toLowerCase())) return "";
		return url.origin;
	} catch {
		return "";
	}
}

export function defaultServer(search: string, builtIn = "") {
	const params = new URLSearchParams(search);
	return normalizeServer(params.get("server") ?? builtIn);
}

export const webServerKey = "super-toolbox:web-server";
export const webServiceId = (origin: string) => "web:" + encodeURIComponent(origin);

export function selectedServer() {
	if (typeof window === "undefined" || window.superToolboxDesktop || !window.location) return "";
	const {pathname, search} = window.location;
	if (/^\/(?:lan-upload\/?$|lan-receive\/?$|share\/[^/]+)/.test(pathname)) return "";
	const origin = defaultServer(search, lastServer());
	return hasSavedSession(origin) ? origin : "";
}

export function lastServer() {
	try {
		return normalizeServer(window.sessionStorage.getItem(webServerKey) ?? window.localStorage?.getItem(webServerKey) ?? "");
	} catch {
		return "";
	}
}

export function hasSavedSession(server: string) {
	const origin = normalizeServer(server);
	if (!origin || window.superToolboxDesktop) return false;
	const saved = readCredential(credentialKey(webServiceId(origin)));
	return !!saved && (saved.expiresAt == null || saved.expiresAt > Date.now());
}

const loopbackHosts = new Set(["localhost", "[::1]", "127.0.0.1"]);

export function isLocalWebService(pageHostname: string, serverOrigin: string) {
	return loopbackHosts.has(pageHostname) && (!serverOrigin || loopbackHosts.has(new URL(serverOrigin).hostname));
}

export function webAccessLink(address: string, desktop: boolean) {
	const url = new URL(address);
	const local = loopbackHosts.has(url.hostname);
	if (desktop && local) url.hostname = "127.0.0.1";
	const label = local ? "本机访问" : desktop ? "局域网访问" : "Web 访问";
	url.searchParams.set("server", url.origin);
	return {label, address: url.origin, href: url.href};
}
