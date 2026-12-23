import {userStorage} from "../../utils/userStorage.ts";
const STORAGE_KEY = "http-client-open-request-tabs";

export const REQUEST_WORKSPACE_ID = "http-client-request-workspace";

type RequestTabState = {keys: string[]; activeKey: string | null};
export type RequestTabCloseScope = "one" | "others" | "right" | "left" | "all";

export function parseRequestTabs(raw: string | null): RequestTabState {
	try {
		const saved = JSON.parse(raw ?? "null");
		const keys: string[] = Array.isArray(saved?.keys)
			? [...new Set<string>(saved.keys.filter((key: unknown): key is string =>
				typeof key === "string" && /^(request|case|historyItem):.+$/.test(key)
			))]
			: [];
		return {keys, activeKey: keys.includes(saved?.activeKey) ? saved.activeKey : null};
	} catch {
		return {keys: [], activeKey: null};
	}
}

export function readRequestTabs(): RequestTabState {
	try {
		return parseRequestTabs(userStorage.getItem(STORAGE_KEY));
	} catch {
		return {keys: [], activeKey: null};
	}
}

export function saveRequestTabs(state: RequestTabState) {
	try {
		userStorage.setItem(STORAGE_KEY, JSON.stringify(state));
	} catch {
		// The tabs still work when browser storage is unavailable.
	}
}

export function openRequestTab(keys: string[], key: string) {
	return keys.includes(key) ? keys : [...keys, key];
}

export function getRequestTabCloseKeys(keys: string[], key: string, scope: RequestTabCloseScope) {
	const index = keys.indexOf(key);
	if (index === -1) return [];
	switch (scope) {
		case "one": return [key];
		case "others": return keys.filter((item) => item !== key);
		case "right": return keys.slice(index + 1);
		case "left": return keys.slice(0, index);
		case "all": return keys;
	}
}

export function nextRequestTabAfterClose(keys: string[], closed: ReadonlySet<string>, activeKey: string | null) {
	if (!activeKey || !closed.has(activeKey)) return activeKey;
	const index = keys.indexOf(activeKey);
	return keys.slice(index + 1).find((key) => !closed.has(key))
		?? keys.slice(0, index).findLast((key) => !closed.has(key))
		?? null;
}

export function requestTabId(key: string) {
	return `http-client-tab-${key}`;
}
