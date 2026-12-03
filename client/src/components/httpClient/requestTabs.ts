const STORAGE_KEY = "http-client-open-request-tabs";

export const REQUEST_WORKSPACE_ID = "http-client-request-workspace";

type RequestTabState = {keys: string[]; activeKey: string | null};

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
		return parseRequestTabs(localStorage.getItem(STORAGE_KEY));
	} catch {
		return {keys: [], activeKey: null};
	}
}

export function saveRequestTabs(state: RequestTabState) {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
	} catch {
		// The tabs still work when browser storage is unavailable.
	}
}

export function openRequestTab(keys: string[], key: string) {
	return keys.includes(key) ? keys : [...keys, key];
}

export function closeRequestTab(keys: string[], key: string, activeKey: string | null): RequestTabState {
	const index = keys.indexOf(key);
	if (index === -1) return {keys, activeKey};
	return {
		keys: keys.filter((item) => item !== key),
		activeKey: key === activeKey ? keys[index + 1] ?? keys[index - 1] ?? null : activeKey
	};
}

export function requestTabId(key: string) {
	return `http-client-tab-${key}`;
}
