export const KEEP_ALIVE_PATHS = [
	"/json-tools",
	"/json-editor",
	"/tencent-cos",
	"/image-tools",
	"/batch-download",
	"/iconfont",
	"/redis",
	"/database-manager",
	"/code-convert",
	"/db-migrate",
	"/lan-share",
	"/document-viewer",
	"/mind-map",
	"/log-analyzer",
	"/quick-sql",
	"/http-client",
	"/mcp-settings",
	"/git",
] as const;

export type KeepAlivePath = (typeof KEEP_ALIVE_PATHS)[number];

export const DEFAULT_ROUTE: KeepAlivePath = "/json-tools";

export const LAST_ROUTE_KEY = "node-tools:last-route";
export const SIDER_COLLAPSED_KEY = "node-tools:sider-collapsed";

const KEEP_ALIVE_SET = new Set<string>(KEEP_ALIVE_PATHS);

export function isKeepAlivePath(pathname: string): pathname is KeepAlivePath {
	return KEEP_ALIVE_SET.has(pathname);
}

export function matchKeepAlivePath(pathname: string): KeepAlivePath | null {
	return isKeepAlivePath(pathname) ? pathname : null;
}

export function normalizeLastRoute(raw: string | null): KeepAlivePath {
	if (raw && isKeepAlivePath(raw)) return raw;
	return DEFAULT_ROUTE;
}

export function readLastRoute(): KeepAlivePath {
	try {
		return normalizeLastRoute(localStorage.getItem(LAST_ROUTE_KEY));
	} catch {
		return DEFAULT_ROUTE;
	}
}

export function writeLastRoute(path: KeepAlivePath): void {
	try {
		localStorage.setItem(LAST_ROUTE_KEY, path);
	} catch {
		// quota / private mode
	}
}

export function readSiderCollapsed(): boolean {
	try {
		return localStorage.getItem(SIDER_COLLAPSED_KEY) === "1";
	} catch {
		return false;
	}
}

export function writeSiderCollapsed(collapsed: boolean): void {
	try {
		localStorage.setItem(SIDER_COLLAPSED_KEY, collapsed ? "1" : "0");
	} catch {
		// ignore
	}
}
