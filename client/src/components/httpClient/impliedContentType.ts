import type {HttpBodyMode, HttpKvItem} from "../../http/httpClient.ts";

export function impliedContentType(bodyMode: HttpBodyMode): string | null {
	if (bodyMode === "json") return "application/json";
	if (bodyMode === "urlencoded") return "application/x-www-form-urlencoded";
	return null;
}

function isEnabledContentType(item: HttpKvItem): boolean {
	return item.enabled !== false && item.key.trim().toLowerCase() === "content-type";
}

export function generatedContentTypeHeader(
	bodyMode: HttpBodyMode,
	headers: HttpKvItem[]
): {key: string; value: string}[] {
	const value = impliedContentType(bodyMode);
	if (!value) return [];
	if (headers.some(isEnabledContentType)) return [];
	return [{key: "Content-Type", value}];
}
