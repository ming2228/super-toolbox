const MAX_FORMAT_CHARS = 64 * 1024 * 1024;

export function formatJsonWhitespace(text:string, space = 2, maxChars = MAX_FORMAT_CHARS) {
	return format(text, space, Math.min(maxChars, MAX_FORMAT_CHARS), false);
}

export function previewJsonWhitespace(text:string, maxChars:number) {
	const limit = Math.max(0, Math.min(Math.floor(maxChars) || 0, MAX_FORMAT_CHARS));
	const pretty = format(text, 2, limit + 1, true);
	return pretty.length > limit
		? {text: pretty.slice(0, limit) + "\n…(已截断预览)", truncated: true}
		: {text: pretty, truncated: false};
}

// Input must be valid JSON. Only change whitespace, preserving number
// literals (including long IDs), duplicate keys and string escapes.
function format(text:string, space:number, maxChars:number, preview:boolean) {
	const indent = " ".repeat(Math.min(10, Math.max(0, space)));
	let depth = 0;
	let previous = "";
	const parts:string[] = [];
	const chunks:string[] = [];
	let size = 0;
	const delimiters = " \t\r\n{}[],:";
	for (let pos = 0; pos < text.length;) {
		const start = pos;
		const first = text[pos++];
		if (" \t\r\n".includes(first)) continue;
		// Read at most one character beyond the output budget. A preview can
		// stop inside a quoted string without matching or copying the remainder.
		const end = Math.min(text.length, start + maxChars - size + 1);
		if (first === '"') {
			while (pos < end) {
				const c = text[pos++];
				if (c === '"') break;
				if (c === "\\") pos++;
			}
		} else if (!delimiters.includes(first)) {
			while (pos < end && !delimiters.includes(text[pos])) pos++;
		}
		const token = text.slice(start, pos);
		const closing = token === "]" || token === "}";
		if (closing) depth--;
		const opening = previous === "[" || previous === "{";
		const newline = indent && (opening !== closing || previous === ",");
		const pad = indent && previous === ":";
		const width = token.length + (newline ? 1 + depth * indent.length : pad ? 1 : 0);
		if (size + width > maxChars) {
			if (!preview) throw new RangeError("缩进后内容过大，请减少嵌套或记录数");
			const remaining = maxChars - size;
			const prefix = newline ? "\n" + " ".repeat(Math.min(remaining, depth * indent.length)) : pad ? " " : "";
			parts.push((prefix + token.slice(0, remaining)).slice(0, remaining));
			break;
		}
		size += width;
		if (newline) {
			parts.push("\n" + indent.repeat(depth));
		}
		if (pad) parts.push(" ");
		parts.push(token);
		if (token === "[" || token === "{") depth++;
		previous = token;
		// Flush periodically to avoid building a chain of millions of string fragments.
		if (parts.length >= 4096) {
			chunks.push(parts.join(""));
			parts.length = 0;
		}
	}
	chunks.push(parts.join(""));
	return chunks.join("");
}
