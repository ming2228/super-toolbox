export const PATH_PLACEHOLDER_RE = /(?<!\{)\{([^{}]+)\}(?!\})/g;

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

export function pathPlaceholderKeys(pathUrl: string): string[] {
	const keys: string[] = [];
	const re = new RegExp(PATH_PLACEHOLDER_RE.source, PATH_PLACEHOLDER_RE.flags);
	let match: RegExpExecArray | null;
	while ((match = re.exec(pathUrl))) {
		const key = String(match[1] ?? "").trim();
		if (key && !keys.includes(key)) keys.push(key);
	}
	return keys;
}

export function splitUrlQuery(displayed: string): {
	pathUrl: string;
	query: {key: string; value: string; enabled: boolean}[];
} {
	const qIndex = displayed.indexOf("?");
	if (qIndex < 0) return {pathUrl: displayed, query: []};
	const pathUrl = displayed.slice(0, qIndex);
	const query: {key: string; value: string; enabled: boolean}[] = [];
	const params = new URLSearchParams(displayed.slice(qIndex + 1));
	for (const [key, value] of params.entries()) {
		query.push({key, value, enabled: true});
	}
	return {pathUrl, query};
}

export function syncPathItems(
	pathUrl: string,
	existing: {key: string; value: string; enabled?: boolean; remark?: string}[]
): {key: string; value: string; enabled: boolean; remark?: string}[] {
	const prev = new Map(existing.map((p) => [p.key, p]));
	return pathPlaceholderKeys(pathUrl).map((key) => {
		const row = prev.get(key);
		return {
			key,
			value: row?.value ?? "",
			enabled: row?.enabled !== false,
			...(row && "remark" in row && row.remark ? {remark: row.remark} : {})
		};
	});
}

export function serializeQuery(
	query: {key: string; value: string; enabled?: boolean; remark?: string}[]
): string {
	const params = new URLSearchParams();
	for (const row of query) {
		if (row.enabled === false || !row.key) continue;
		params.append(row.key, row.value);
	}
	return params.toString();
}

export function displayUrl(
	pathUrl: string,
	query: {key: string; value: string; enabled?: boolean}[]
): string {
	const qs = serializeQuery(query);
	return qs ? `${pathUrl}?${qs}` : pathUrl;
}

export function applyPathParams(
	pathUrl: string,
	path: {key: string; value: string; enabled?: boolean}[]
): string {
	const byKey = new Map(path.map((p) => [p.key, p]));
	return pathUrl.replace(new RegExp(PATH_PLACEHOLDER_RE.source, PATH_PLACEHOLDER_RE.flags), (_all, raw: string) => {
		const key = String(raw).trim();
		const value = byKey.get(key)?.value ?? "";
		if (!value.trim()) throw httpError(400, `路径参数 ${key} 未填写`);
		return value;
	});
}
