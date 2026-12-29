import {isLocalWebService, selectedServer} from "./webServer.ts";

export const webOrigin = selectedServer();

declare global {
	interface Window {
		readonly superToolboxDesktop?: true;
		readonly superToolboxSession?: string;
		readonly superToolboxMedia?: string;
	}
}

export function isDesktopApp(): boolean {
	return typeof window !== "undefined" && window.superToolboxDesktop === true;
}

/** App 本机代理负责保存，Web 仅在页面和服务都位于回环地址时可用。 */
export function canUseLocalExports(): boolean {
	return isDesktopApp() || (typeof window !== "undefined" && !!window.location &&
		isLocalWebService(window.location.hostname, webOrigin));
}

/** Keep all tools on the service selected at login for this document. */
export function apiUrl(path: string): string {
	const base = webOrigin;
	const p = path.startsWith("/") ? path : `/${path}`;
	return `${base}${p}`;
}

let desktopOrigin: URL | undefined;
export function setDesktopOrigin(origin: string) {
	if (isDesktopApp()) desktopOrigin = new URL(origin);
}

/** A browser socket cannot send the desktop proxy's custom routing headers. */
export function serviceSocketUrl(path: string): string {
	const url = new URL(browserAddress(apiUrl(path)), desktopOrigin ?? window.location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.href;
}

/** A TLS reverse proxy can forward the same host over HTTP. Leave other listeners unchanged. */
export function browserAddress(value: string, page: Pick<Location,"protocol"|"host"> = desktopOrigin ?? window.location): string {
	if (page.protocol !== "https:") return value;
	try {
		const url = new URL(value);
		if (url.protocol === "http:" && url.host === page.host) return value.replace(/^http:/, "https:");
	} catch {
		// Preserve a non-URL address supplied by a custom deployment.
	}
	return value;
}
