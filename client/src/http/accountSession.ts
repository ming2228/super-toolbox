import type {AxiosInstance, AxiosResponse} from "axios";
import {hasSavedSession, normalizeServer, webServerKey, webServiceId} from "./webServer.ts";
import {isDesktopApp, webOrigin, setDesktopOrigin} from "./apiBase.ts";
import {usesLocalService, activeServiceId, sessionKey, rememberUser} from "./serviceContext.ts";
import {readCredential, storageKeys, writeCredential, type Credential} from "./sessionStore.ts";

export {hasSavedSession};

const key = sessionKey();
const header = "X-Super-Toolbox-Account";
// Keep the current document bound to its original account during a switch.
let accountSession = "";
let timer: number | undefined;

export function savedServers(): string[] {
	if (isDesktopApp()) return [];
	const prefix = sessionKey(webServiceId(""));
	const origins = new Set<string>();
	for (const name of [...storageKeys("localStorage"), ...storageKeys("sessionStorage")]) {
		if (!name.startsWith(prefix)) continue;
		try {
			const origin = normalizeServer(decodeURIComponent(name.slice(prefix.length)));
			if (hasSavedSession(origin)) origins.add(origin);
		} catch { /* Ignore malformed keys. */ }
	}
	return [...origins];
}

function selectServer(origin: string) {
	window.sessionStorage.setItem(webServerKey, origin);
	window.localStorage?.setItem(webServerKey, origin);
}

export function switchToSavedSession(server: string) {
	const origin = normalizeServer(server);
	if (!hasSavedSession(origin)) throw new Error("请重新登录");
	selectServer(origin);
}

export function restoreAccountSession() {
	if (!usesLocalService()) accountSession = readCredential(key)?.token ?? "";
	return accountSession;
}

export function setAccountSession(token: string) {
	if (!token) {
		if (timer !== undefined) window.clearTimeout(timer);
		rememberUser();
		if (!usesLocalService() && accountSession && readCredential(key)?.token === accountSession) {
			window.localStorage?.removeItem(key);
			window.sessionStorage.removeItem(key);
		}
	}
	accountSession = token;
}

export function prepareLogin(server?: string) {
	const origin = server === undefined ? webOrigin : normalizeServer(server);
	const target = origin ? sessionKey(webServiceId(origin)) : key;
	const before = readCredential(target)?.token;
	if (server === undefined && accountSession && before !== accountSession) {
		throw new Error("登录状态已变更，请刷新页面");
	}
	return (data: Credential) => {
		if (!data?.token || typeof data.token !== "string") throw new Error("服务端未返回登录凭证");
		if (readCredential(target)?.token !== before) throw new Error("登录状态已变更，请刷新页面");
		writeCredential(target, data);
		if (origin) selectServer(origin);
		accountSession = "";
	};
}

const day = 24 * 60 * 60 * 1000;

export function validateSession(token: string, data: Credential, renew: () => Promise<Credential>) {
	if (usesLocalService()) return setAccountSession(data.token);
	if (!token || data.token !== token || accountSession !== token || readCredential(key)?.token !== token) {
		throw new Error("登录状态已变更，请刷新页面");
	}
	if (webOrigin) selectServer(webOrigin);
	writeCredential(key, data);
	if (timer !== undefined) window.clearTimeout(timer);
	if (!data.expiresAt || !Number.isFinite(data.expiresAt)) return;

	// Use one timer per document, including for root accounts without permission polling.
	const schedule = (delay: number) => {
		timer = window.setTimeout(check, Math.min(delay, 7 * day));
	};
	const check = async () => {
		const saved = readCredential(key);
		if (accountSession !== token) return;
		if (!saved) {
			setAccountSession("");
			return window.location.reload();
		}
		if (saved.token !== token || !saved.expiresAt) return;
		const remaining = saved.expiresAt - Date.now();
		if (remaining >= day) return schedule(remaining - day + 1);
		if (remaining <= 0) {
			setAccountSession("");
			return window.location.reload();
		}
		try {
			const next = await renew();
			if (accountSession !== token || readCredential(key)?.token !== token) return;
			if (next?.token === token && next.expiresAt && next.expiresAt > saved.expiresAt) {
				writeCredential(key, next);
				return schedule(Math.max(60000, next.expiresAt - Date.now() - day + 1));
			}
		} catch { /* Retry transient failures without interrupting valid requests. */ }
		if (accountSession === token) schedule(60000);
	};
	void check();
}

function checkSession(response?: AxiosResponse) {
	if (!response || !accountSession || usesLocalService()) return;
	if (response.status !== 401 && !(response.data?.success === false && response.data.code === 401)) return;
	if ((response.config.headers.get(header) ?? response.config.headers.get("X-Node-Tools-Account")) !== accountSession) return;
	setAccountSession("");
	window.location.reload();
}

export function attachAccountSession(instance: AxiosInstance) {
	instance.interceptors.request.use(config => {
		if (typeof window === "undefined") return config;
		if (webOrigin && !config.baseURL) config.baseURL = webOrigin;
		const url = new URL(instance.getUri(config), window.location.href);
		if (url.origin === (webOrigin || window.location.origin)) {
			// XHR follows redirects and can forward custom headers to another origin.
			if (!isDesktopApp() && Array.isArray(config.adapter)) {
				config.adapter = "fetch";
				config.fetchOptions = {...config.fetchOptions, mode: url.origin === window.location.origin ? "same-origin" : "cors", redirect: "error"};
			}
			if (window.superToolboxSession) config.headers.set("X-Super-Toolbox-Desktop", window.superToolboxSession);
			if (isDesktopApp() && (url.pathname.startsWith("/jsonEditor/local/") || url.pathname === "/serviceConnections" || url.pathname.startsWith("/serviceConnections/"))) return config;
			if (isDesktopApp() && activeServiceId() !== "local") {
				config.headers.set("X-Super-Toolbox-Service", activeServiceId());
				if (url.pathname === "/accounts/session") config.timeout = 12000;
			}
			if (accountSession && url.pathname !== "/accounts/recover") config.headers.set(header, accountSession);
			// 1.0.0 remote CORS preflights accept only the original header names.
			if (webOrigin && !isDesktopApp()) {
				for (const name of ["Account", "Database", "MCP-Settings", "Server-Settings"]) {
					const key = "X-Super-Toolbox-" + name;
					if (!config.headers.has(key)) continue;
					config.headers.set("X-Node-Tools-" + name, config.headers.get(key));
					config.headers.delete(key);
				}
			}
		}
		return config;
	});
	instance.interceptors.response.use(response => {
		if (isDesktopApp() && activeServiceId() !== "local" && response.headers["x-super-toolbox-origin"]) {
			setDesktopOrigin(response.headers["x-super-toolbox-origin"]);
		}
		checkSession(response);
		return response;
	}, error => {
		checkSession(error?.response);
		return Promise.reject(error);
	});
}
