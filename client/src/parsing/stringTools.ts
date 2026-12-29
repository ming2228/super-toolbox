import {dateFromTimeText} from "../../../rust-server/scripts/core/utils/stringToolsTime.ts";

export type Conversion = {input: string; decode: boolean};

export function convertText({input, decode}: Conversion) {
	if (!decode) {
		const bytes = new TextEncoder().encode(input);
		const chunks = [];
		for (let i = 0; i < bytes.length; i += 24576) {
			chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
		}
		return chunks.join("");
	}
	// atob accepts whitespace, missing padding and non-zero trailing bits. Rust STANDARD rejects all three.
	if (input.length % 4 || /[^A-Za-z0-9+/=]/.test(input)) throw Error("Invalid Base64");
	const raw = atob(input);
	if (btoa(raw.slice(-((raw.length % 3) || 3))) !== input.slice(-4)) throw Error("Invalid Base64");
	const bytes = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
	return new TextDecoder("utf-8", {ignoreBOM:true}).decode(bytes);
}

export function explicitTimestamp(input: string, unit: "ms" | "s") {
	if (!/T.*(?:Z|[+-]\d\d:\d\d)$/.test(input.trim())) return undefined;
	const date = dateFromTimeText(input);
	if (!date) return null;
	return String(unit === "ms" ? date.getTime() : Math.floor(date.getTime() / 1000));
}
