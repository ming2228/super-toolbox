import {credentialKey} from "./sessionStore.ts";
import {isLocalWebService, webServiceId} from "./webServer.ts";
import {isDesktopApp, webOrigin} from "./apiBase.ts";

const activeKey = "super-toolbox:service";
const valid = (id: string) => id === "local" || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);

function initialService() {
	if (!isDesktopApp()) return webOrigin ? webServiceId(webOrigin) : "local";
	try {
		const page = new URL(window.location.href);
		const initial = page.searchParams.get("service");
		if (initial && valid(initial)) {
			window.localStorage.setItem(activeKey, initial);
			page.searchParams.delete("service");
			window.history.replaceState(window.history.state, "", page);
			return initial;
		}
		const saved = window.localStorage.getItem(activeKey);
		return saved && valid(saved) ? saved : "local";
	} catch {
		return "local";
	}
}

// Keep in-flight requests and unload handlers on this document's original service.
const current = initialService();
export const activeServiceId = () => current;
export const usesLocalService = () => isDesktopApp() && current === "local";
// Desktop connections can use a loopback proxy even when the selected service is remote.
export function isLocalRunnerService() {
	if (isDesktopApp()) return usesLocalService();
	return isLocalWebService(window.location.hostname, webOrigin);
}
export const sessionKey = (id = current) => credentialKey(id);
const identityKey = (id: string) => "super-toolbox:service-user:" + id;

export function switchService(id: string) {
	if (!isDesktopApp() || !valid(id)) throw new Error("无效的服务连接");
	// Persist only in the new document. A draft may cancel beforeunload.
	window.location.replace("/?service=" + encodeURIComponent(id));
}

export function rememberUser(name?: string) {
	if (!isDesktopApp()) return;
	try {
		if (name) window.sessionStorage.setItem(identityKey(current), name);
		else window.sessionStorage.removeItem(identityKey(current));
	} catch { /* The optional account label is not a credential. */ }
}

export function serviceUsername(id: string) {
	try { return window.sessionStorage.getItem(identityKey(id)) ?? undefined; }
	catch { return undefined; }
}

export function forgetService(id: string) {
	if (id === "local" || !valid(id)) return;
	window.localStorage.removeItem(sessionKey(id));
	window.sessionStorage.removeItem(sessionKey(id));
	window.sessionStorage.removeItem(identityKey(id));
	const prefix = "super-toolbox:service:" + id + ":";
	for (const key of Object.keys(window.localStorage)) {
		if (key.startsWith(prefix)) window.localStorage.removeItem(key);
	}
}
