const entities: Record<string, string> = {lt:"<", gt:">", amp:"&", quot:'"', apos:"'", nbsp:" "};

// Treat model output as text. Never attach markup, URLs or event handlers to a document.
function decode(value: string) {
	return value.trim().replace(/&(#x[a-f\d]+|#\d+|lt|gt|amp|quot|apos|nbsp);/gi, (raw, key: string) => {
		if (!key.startsWith("#")) return entities[key.toLowerCase()];
		const n = key[1].toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
		return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : raw;
	});
}

const limit = 20000;
function rectangular(rows: string[][]) {
	const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
	if (!width || width * rows.length > limit) return [];
	return rows.map(row => Array.from({length: width}, (_, i) => row[i] ?? ""));
}

type Span = {rowSpan: number; colSpan: number};
// Keys are "row,column"; null indicates a covered cell.
type Spans = Map<string, Span | null>;
function merge(spans: Spans, i: number, j: number, height: number, width: number) {
	if (height === 1 && width === 1) return;
	for (let y = i; y < i + height; y++) {
		for (let x = j; x < j + width; x++) spans.set(y + "," + x, null);
	}
	spans.set(i + "," + j, {rowSpan: height, colSpan: width});
}

function otsl(text: string, spans: Spans) {
	const rows: string[][] = [];
	const tags: string[][] = [];
	let row: string[] = [];
	for (const part of text.split(/(?=<(?:fcel|ecel|lcel|ucel|xcel|ched|rhed|srow|nl)>)/i)) {
		const token = /^<(fcel|ecel|lcel|ucel|xcel|ched|rhed|srow|nl)>/i.exec(part);
		if (!token) continue;
		const tag = token[1].toLowerCase();
		if (tag !== "nl") (tags[rows.length] ??= []).push(tag);
		if (tag === "nl") {
			if (row.length) rows.push(row);
			row = [];
		} else if (["fcel","ched","rhed","srow"].includes(tag)) {
			row.push(decode(part.slice(token[0].length).replace(/\s*\x60\x60\x60\s*$/, "")));
		} else if (["ecel","lcel","ucel","xcel"].includes(tag)) row.push("");
	}
	if (row.length) rows.push(row);
	const result = rectangular(rows);
	// Merge only complete rectangles. Broken model spans never hide data.
	result.forEach((row, i) => row.forEach((_, j) => {
		if (["lcel", "ucel", "xcel"].includes(tags[i][j])) return;
		let width = 1, height = 1;
		while (tags[i][j + width] === "lcel") width++;
		while (tags[i + height]?.[j] === "ucel") height++;
		if (height * width > limit) return;
		for (let y = 1; y < height; y++) {
			for (let x = 1; x < width; x++) if (tags[i + y][j + x] !== "xcel") return;
		}
		merge(spans, i, j, height, width);
	}));
	return result;
}

function html(text: string, spans: Spans) {
	const rows: string[][] = [];
	let i = -1, count = 0;
	for (const row of text.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
		i++;
		rows[i] ??= [];
		let j = 0;
		for (const cell of row[1].matchAll(/<t[hd]\b([^>]*)>([\s\S]*?)<\/t[hd]\s*>/gi)) {
			const width = Number(/\bcolspan\s*=\s*["']?(\d+)/i.exec(cell[1])?.[1] || 1);
			const height = Number(/\browspan\s*=\s*["']?(\d+)/i.exec(cell[1])?.[1] || 1);
			count += width * height;
			if (!width || !height || count > limit) return [];
			while (rows[i][j] !== undefined) j++;
			merge(spans, i, j, height, width);
			for (let y = i; y < i + height; y++) {
				rows[y] ??= [];
				for (let x = j; x < j + width; x++) {
					if (rows[y][x] !== undefined) return [];
					rows[y][x] = "";
				}
			}
			rows[i][j] = decode(cell[2].replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""));
			j += width;
		}
	}
	return rectangular(rows);
}

function delimited(text: string) {
	const lines = text.trim().split(/\r?\n/).filter(line => line.includes("|") || line.includes("\t"));
	if (!lines.length) return [];
	const sep = lines[0].includes("\t") ? "\t" : "|";
	const rows = lines.map(line => (sep === "|" ? line.trim().replace(/^\||\|$/g,"") : line)
		.split(sep).map(decode)).filter(row => !row.every(value => /^:?-{2,}:?$/.test(value)));
	return rows.length > 1 && rows[0].length > 1 && rows.every(row => row.length === rows[0].length)
		? rectangular(rows) : [];
}

export function parseGrid(text: string) {
	const spans: Spans = new Map();
	const rows = /<(?:fcel|ecel|ched|rhed|srow)>/i.test(text) ? otsl(text, spans)
		: /<tr\b/i.test(text) ? html(text, spans) : delimited(text);
	return {rows, spans};
}

export function parseTable(text: string) {
	return parseGrid(text).rows;
}

function literal(value: string) {
	return /^[\s\x00-\x1f]*[=+\-@＝＋－＠]|^[\t\r\n]/.test(value) ? "'" + value : value;
}

export function spreadsheetText(rows: string[][]) {
	return rows.map(row => row.map(value => literal(value).replace(/[\t\r\n]+/g, " ")).join("\t")).join("\r\n");
}

export function csvText(rows: string[][]) {
	return "\ufeff" + rows.map(row => row.map(value => {
		// Keep even whitespace-prefixed formulas literal in spreadsheet readers.
		const safe = literal(value);
		return '"' + safe.replaceAll('"', '""') + '"';
	}).join(",")).join("\r\n");
}

function amount(text: string) {
	const number = text.trim().replace(/[%％]$/, "").replace(/^[$¥￥€]/, "");
	if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(number)) return NaN;
	return Number(number.replaceAll(",", ""));
}

export function chartSeries(rows: string[][], transpose: boolean) {
	const data = transpose ? rows[0].map((_, j) => rows.map(row => row[j])) : rows;
	const header = data[0].slice(1).some(value => !Number.isFinite(amount(value)));
	const body = header ? data.slice(1) : data;
	return data[0].slice(1).map((value, j) => {
		const points = body.map(row => ({label:row[0], raw:row[j + 1], value:amount(row[j + 1])}));
		const units = new Set(points.map(point => /[%％]$/.test(point.raw.trim())));
		const valid = points.length > 0 && units.size === 1 &&
			points.every(point => point.label.trim() && Number.isFinite(point.value));
		return {title:(header && value) || (transpose ? "第 " + (j + 2) + " 行" : "第 " + (j + 2) + " 列"),
			points, valid, unit:units.has(true) ? "%" : ""};
	});
}
