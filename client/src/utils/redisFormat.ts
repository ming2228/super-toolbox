export type StringViewMode = "json-pretty" | "json-compact" | "text" | "hex";

export function tryParseJson(text: string): { ok: true; data: unknown } | { ok: false; error: string } {
	try {
		return {ok: true, data: JSON.parse(text)};
	} catch (e) {
		return {ok: false, error: (e as Error).message};
	}
}

/** 仅当解析结果为 JSON 对象或数组时适合美化展示（排除数字、字符串、布尔、null 等标量） */
export function canUseJsonPretty(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed) return false;
	const parsed = tryParseJson(trimmed);
	if (!parsed.ok) return false;
	return parsed.data !== null && typeof parsed.data === "object";
}

export function formatStringView(raw: string, mode: StringViewMode, encoding: "utf8" | "binary" = "utf8"): string {
	if (encoding === "binary" || mode === "hex") return raw;
	if (mode === "text") return raw;
	const parsed = tryParseJson(raw.trim());
	if (!parsed.ok) return raw;
	return mode === "json-compact" ? JSON.stringify(parsed.data) : JSON.stringify(parsed.data, null, 2);
}

export function textToHex(text: string): string {
	const bytes = new TextEncoder().encode(text);
	return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

export function hexToText(hex: string): string {
	const bytes = hex.match(/.{1,2}/g)?.map(b => parseInt(b, 16)) || [];
	return new TextDecoder().decode(new Uint8Array(bytes));
}
