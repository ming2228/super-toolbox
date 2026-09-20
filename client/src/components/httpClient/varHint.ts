export type OpenTemplate = {from: number; prefix: string};

export function findOpenTemplate(text: string, cursor: number): OpenTemplate | null {
	const from = text.lastIndexOf("{{", Math.max(0, cursor));
	if (from < 0) return null;
	if (cursor < from + 2) return null;
	const inner = text.slice(from + 2, cursor);
	if (inner.includes("}}")) return null;
	const after = text.slice(cursor);
	const closeRel = after.indexOf("}}");
	if (closeRel >= 0 && !after.slice(0, closeRel).includes("{{") && closeRel > 0) {
		// Closer exists after cursor with leftover name text — template already closed.
		return null;
	}
	return {from, prefix: inner};
}

export function filterVarNames(names: string[], prefix: string): string[] {
	return names.filter((n) => n.startsWith(prefix));
}

export function applyVarHint(
	text: string,
	cursor: number,
	name: string
): {text: string; cursor: number} | null {
	const open = findOpenTemplate(text, cursor);
	if (!open) return null;
	const alreadyClosed = text.slice(cursor, cursor + 2) === "}}";
	const insert = alreadyClosed ? name : `${name}}}`;
	const next = text.slice(0, open.from + 2) + insert + text.slice(cursor);
	return {text: next, cursor: open.from + 2 + name.length + 2};
}

export function mergeVarNames(a: string[], b: string[]): string[] {
	return [...new Set([...a, ...b].filter((k) => k.length > 0))].sort((x, y) => x.localeCompare(y));
}

export const MOCK_HINTS = [
	"cname",
	"name",
	"email",
	"integer",
	"float",
	"boolean",
	"guid",
	"id",
	"datetime",
	"date",
	"now",
	"url",
	"ip"
];

export function findOpenAt(text: string, cursor: number): OpenTemplate | null {
	if (findOpenTemplate(text, cursor)) return null;
	const from = text.lastIndexOf("@", Math.max(0, cursor - 1));
	if (from < 0) return null;
	if (cursor < from + 1) return null;
	const prefix = text.slice(from + 1, cursor);
	if (!/^[A-Za-z0-9_]*$/.test(prefix)) return null;
	return {from, prefix};
}

export function filterMockHints(prefix: string): string[] {
	return MOCK_HINTS.filter((n) => n.startsWith(prefix));
}

export function applyAtHint(
	text: string,
	cursor: number,
	name: string
): {text: string; cursor: number} | null {
	const open = findOpenAt(text, cursor);
	if (!open) return null;
	const insert = `@${name}`;
	const next = text.slice(0, open.from) + insert + text.slice(cursor);
	return {text: next, cursor: open.from + insert.length};
}
