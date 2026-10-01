import type {SideBySideRow} from "./gitLogModel.ts";

export type HighlightToken = {className: string | null; text: string};
export type HighlightLine = HighlightToken[];

const EXTENSION_ALIASES: Record<string, string> = {
	kt: "kotlin",
	kts: "kotlin",
	java: "java",
	xml: "xml",
	gradle: "gradle",
	js: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	jsx: "javascript",
	ts: "typescript",
	tsx: "typescript",
	yml: "yaml",
	md: "markdown",
	py: "python",
	rb: "ruby",
	rs: "rust",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	htm: "xml",
	html: "xml",
	cc: "cpp",
	cpp: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	hh: "cpp",
	cs: "csharp",
	h: "c"
};

export function pathExtension(filePath: string): string | null {
	const base = filePath.split(/[/\\]/).pop() ?? "";
	const dot = base.lastIndexOf(".");
	if (dot <= 0 || dot === base.length - 1) return null;
	return base.slice(dot + 1).toLowerCase();
}

export function languageIdFromGlobKey(file: string): string | null {
	const path = file.split("?")[0] ?? "";
	if (!path.endsWith(".js")) return null;
	const base = path.split(/[/\\]/).pop() ?? "";
	const id = base.slice(0, -".js".length);
	return id.length > 0 ? id : null;
}

export function globKeyMatchesLanguage(file: string, id: string): boolean {
	const path = file.split("?")[0] ?? "";
	return path.endsWith(`/${id}.js`);
}

export function languageIdForExtension(ext: string, knownLanguageIds: ReadonlySet<string>): string | null {
	const alias = EXTENSION_ALIASES[ext];
	if (alias) return alias;
	if (knownLanguageIds.has(ext)) return ext;
	return null;
}

function decodeEntity(entity: string): string {
	if (entity.startsWith("#x") || entity.startsWith("#X")) {
		const code = Number.parseInt(entity.slice(2), 16);
		return Number.isFinite(code) ? String.fromCodePoint(code) : `&${entity};`;
	}
	if (entity.startsWith("#")) {
		const code = Number.parseInt(entity.slice(1), 10);
		return Number.isFinite(code) ? String.fromCodePoint(code) : `&${entity};`;
	}
	const named: Record<string, string> = {amp: "&", lt: "<", gt: ">", quot: "\""};
	return named[entity] ?? `&${entity};`;
}

function decodeText(raw: string): string {
	return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (_, entity: string) => decodeEntity(entity));
}

function splitHtmlToLines(html: string): HighlightLine[] | null {
	const lines: HighlightLine[] = [[]];
	const stack: string[] = [];
	let i = 0;
	const push = (text: string, className: string | null) => {
		if (text.length === 0) return;
		const line = lines[lines.length - 1];
		const prev = line[line.length - 1];
		if (prev && prev.className === className) prev.text += text;
		else line.push({className, text});
	};
	while (i < html.length) {
		if (html.startsWith("<span", i)) {
			const end = html.indexOf(">", i);
			if (end < 0) return null;
			const open = html.slice(i, end);
			const quoted = /class="([^"]*)"/.exec(open);
			stack.push(quoted?.[1] ?? "");
			i = end + 1;
			continue;
		}
		if (html.startsWith("</span>", i)) {
			if (stack.length === 0) return null;
			stack.pop();
			i += "</span>".length;
			continue;
		}
		if (html[i] === "<") return null;
		const next = html.indexOf("<", i);
		const chunk = html.slice(i, next < 0 ? html.length : next);
		i = next < 0 ? html.length : next;
		const className = stack.length > 0 ? stack[stack.length - 1] || null : null;
		const parts = chunk.split("\n");
		parts.forEach((part, index) => {
			if (index > 0) lines.push([]);
			push(decodeText(part), className);
		});
	}
	if (stack.length > 0) return null;
	return lines;
}

export function linesFromHighlightHtml(html: string, expectedLineCount: number): HighlightLine[] | null {
	const lines = splitHtmlToLines(html);
	if (!lines || lines.length !== expectedLineCount) return null;
	return lines;
}

export function assembleSide(
	rows: SideBySideRow[],
	side: "left" | "right",
	highlightHunk: (source: string, lineCount: number) => HighlightLine[] | null
): Array<HighlightLine | null> | null {
	const placed: Array<HighlightLine | null> = rows.map(() => null);
	const hunkIds = [...new Set(rows.map((row) => row.hunkId))];
	for (const hunkId of hunkIds) {
		const indexes: number[] = [];
		const parts: string[] = [];
		rows.forEach((row, index) => {
			if (row.hunkId !== hunkId) return;
			const cell = row[side];
			if (!cell) return;
			indexes.push(index);
			parts.push(cell.text);
		});
		if (indexes.length === 0) continue;
		const lines = highlightHunk(parts.join("\n"), indexes.length);
		if (!lines || lines.length !== indexes.length) return null;
		indexes.forEach((rowIndex, lineIndex) => {
			placed[rowIndex] = lines[lineIndex];
		});
	}
	return placed;
}
