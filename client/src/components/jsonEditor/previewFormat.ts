// Both inputs are validated JSON. Only change whitespace, preserving number
// literals (including long IDs), duplicate keys and string escapes.
export function formatPreview(text:string) {
	let depth = 0;
	let previous = "";
	const parts:string[] = [];
	const chunks:string[] = [];
	let size = 0;
	for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
		const closing = token === "]" || token === "}";
		if (closing) depth--;
		const opening = previous === "[" || previous === "{";
		const newline = opening !== closing || previous === ",";
		size += token.length + (newline ? 1 + depth * 2 : previous === ":" ? 1 : 0);
		if (size > 64 * 1024 * 1024) throw Error("缩进后内容超过 64M 字符，请减少嵌套或记录数");
		if (newline) {
			parts.push("\n" + "  ".repeat(depth));
		}
		if (previous === ":") parts.push(" ");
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
