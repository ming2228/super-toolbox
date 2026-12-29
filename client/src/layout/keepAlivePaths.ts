import {userStorage} from "../utils/userStorage.ts";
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
	"/project-runner",
	"/mcp-settings",
	"/git",
	"/ai",
] as const;

export type KeepAlivePath = (typeof KEEP_ALIVE_PATHS)[number];

export const DEFAULT_ROUTE: KeepAlivePath = "/json-tools";

export const LAST_ROUTE_KEY = "super-toolbox:last-route";
export const SIDER_COLLAPSED_KEY = "super-toolbox:sider-collapsed";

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
		return normalizeLastRoute(userStorage.getItem(LAST_ROUTE_KEY));
	} catch {
		return DEFAULT_ROUTE;
	}
}

export function writeLastRoute(path: KeepAlivePath): void {
	try {
		userStorage.setItem(LAST_ROUTE_KEY, path);
	} catch {
		// quota / private mode
	}
}

export function readSiderCollapsed(): boolean {
	try {
		return userStorage.getItem(SIDER_COLLAPSED_KEY) === "1";
	} catch {
		return false;
	}
}

export function writeSiderCollapsed(collapsed: boolean): void {
	try {
		userStorage.setItem(SIDER_COLLAPSED_KEY, collapsed ? "1" : "0");
	} catch {
		// ignore
	}
}

export function allowedToolPaths(features?: readonly string[], accountId?: string) {
	return new Set(KEEP_ALIVE_PATHS.filter(path =>
		(path !== "/project-runner" || !!accountId) &&
		((path !== "/git" && path !== "/ai") || accountId === "root") &&
		(!features || features.includes(path.slice(1)))));
}

export function toolDestination(allowed: ReadonlySet<KeepAlivePath>, preferred: KeepAlivePath) {
	return allowed.has(preferred) ? preferred : allowed.values().next().value ?? "/accounts";
}
