import type {AxiosInstance, AxiosResponse} from "axios";
import {webServerKey, webServiceId} from "./webServer.ts";
import {isDesktopApp, webOrigin, setDesktopOrigin} from "./apiBase.ts";
import {usesLocalService, activeServiceId, sessionKey, rememberUser} from "./serviceContext.ts";

const key = sessionKey();
const header = "X-Node-Tools-Account";
// Keep the current document bound to its original account during a switch.
let accountSession = "";

export function restoreAccountSession() {
	if (!usesLocalService()) accountSession = window.sessionStorage.getItem(key) ?? "";
}

export function setAccountSession(token: string) {
	accountSession = token;
	if (!token) rememberUser();
	if (!usesLocalService()) {
		if (token) window.sessionStorage.setItem(key, token);
		else {
			window.sessionStorage.removeItem(key);
			if (webOrigin && window.sessionStorage.getItem(webServerKey) === webOrigin) {
				window.sessionStorage.removeItem(webServerKey);
			}
		}
	}
}

export function saveNextSession(token: string, server?: string) {
	if (!token) throw new Error("服务端未返回登录凭证");
	window.sessionStorage.setItem(server ? sessionKey(webServiceId(server)) : key, token);
	if (server) window.sessionStorage.setItem(webServerKey, server);
	accountSession = "";
}

function checkSession(response?: AxiosResponse) {
	if (!response || !accountSession || usesLocalService()) return;
	if (response.status !== 401 && !(response.data?.success === false && response.data.code === 401)) return;
	if (response.config.headers.get(header) !== accountSession) return;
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
			if (window.nodeToolsSession) config.headers.set("X-Node-Tools-Desktop", window.nodeToolsSession);
			if (isDesktopApp() && (url.pathname === "/serviceConnections" || url.pathname.startsWith("/serviceConnections/"))) return config;
			if (isDesktopApp() && activeServiceId() !== "local") {
				config.headers.set("X-Node-Tools-Service", activeServiceId());
				if (url.pathname === "/accounts/session") config.timeout = 12000;
			}
			if (accountSession && url.pathname !== "/accounts/recover") config.headers.set(header, accountSession);
		}
		return config;
	});
	instance.interceptors.response.use(response => {
		if (isDesktopApp() && activeServiceId() !== "local" && response.headers["x-node-tools-origin"]) {
			setDesktopOrigin(response.headers["x-node-tools-origin"]);
		}
		checkSession(response);
		return response;
	}, error => {
		checkSession(error?.response);
		return Promise.reject(error);
	});
}
