import {selectedServer} from "./webServer.ts";

export const webOrigin = selectedServer();

declare global {
	interface Window {
		readonly nodeToolsDesktop?: true;
		readonly nodeToolsSession?: string;
		readonly nodeToolsMedia?: string;
	}
}

export function isDesktopApp(): boolean {
	return typeof window !== "undefined" && window.nodeToolsDesktop === true;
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
