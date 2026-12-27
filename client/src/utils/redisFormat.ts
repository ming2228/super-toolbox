import {formatJsonWhitespace, previewJsonWhitespace} from "./jsonWhitespace.ts";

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

/** Hash JSON 预览：只 parse 一次，超大内容截断避免卡 UI */
export function formatJsonPreview(raw: string, maxChars = 200_000): string {
	const trimmed = raw.trim();
	if (!trimmed) return raw;
	const parsed = tryParseJson(trimmed);
	if (!parsed.ok) {
		return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw;
	}
	if (parsed.data === null || typeof parsed.data !== "object") {
		return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw;
	}
	return previewJsonWhitespace(trimmed, maxChars).text;
}

export function formatStringView(raw: string, mode: StringViewMode, encoding: "utf8" | "binary" = "utf8"): string {
	if (encoding === "binary" || mode === "hex") return raw;
	if (mode === "text") return raw;
	const parsed = tryParseJson(raw.trim());
	if (!parsed.ok) return raw;
	try {
		return formatJsonWhitespace(raw.trim(), mode === "json-compact" ? 0 : 2);
	} catch (error) {
		if (error instanceof RangeError) return raw;
		throw error;
	}
}

export function textToHex(text: string): string {
	const bytes = new TextEncoder().encode(text);
	return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}

export function isByteHex(hex: string): boolean {
	return hex.length % 2 === 0 && !/[^a-fA-F0-9]/.test(hex);
}

export function hexToText(hex: string): string {
	if (!isByteHex(hex)) throw new Error("Hex 数据必须由完整的十六进制字节组成");
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
}
