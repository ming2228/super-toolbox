// Use one scale for every row so edges still meet across page boundaries.
export function commitLaneLayout(rows: {lane: number; parentLanes: number[]}[]) {
	const last = rows.reduce((max, row) => Math.max(max, row.lane, ...row.parentLanes), 0);
	const width = Math.min(80, (last + 1) * 16);
	const step = last ? (width - 16) / last : 16;
	return {
		width,
		x: (lane: number) => 8 + lane * step,
		stroke: Math.min(2, Math.max(1, step / 3)),
		radius: Math.min(5, Math.max(3, step / 2)),
		throughOpacity: Math.min(1, step / 8)
	};
}

export type GitMainTab = "changes" | "log";

export type DiffLineKind = "add" | "del" | "hunk" | "meta" | "context";

export function diffLineKind(line: string): DiffLineKind {
	if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("\\")) {
		return "meta";
	}
	if (line.startsWith("@@")) return "hunk";
	if (line.startsWith("+")) return "add";
	if (line.startsWith("-")) return "del";
	return "context";
}

export type SideCell = {lineNo: number; text: string};

export type SideBySideRow = {
	left: SideCell | null;
	right: SideCell | null;
	changeId: number | null;
	hunkId: number;
};

export type SideBySideDiff = {
	beforePath: string | null;
	afterPath: string | null;
	rows: SideBySideRow[];
};

function unquoteGitCStylePath(path: string): string {
	if (path.length < 2 || path[0] !== '"' || path[path.length - 1] !== '"') {
		return path;
	}
	const inner = path.slice(1, -1);
	const bytes: number[] = [];
	for (let i = 0; i < inner.length; ) {
		if (inner[i] === "\\" && i + 1 < inner.length) {
			const next = inner[i + 1];
			if (next >= "0" && next <= "7") {
				let value = 0;
				let count = 0;
				let j = i + 1;
				while (j < inner.length && count < 3 && inner[j] >= "0" && inner[j] <= "7") {
					value = (value << 3) + (inner.charCodeAt(j) - 48);
					j++;
					count++;
				}
				bytes.push(value);
				i = j;
				continue;
			}
			const mapped = next === "n" ? 0x0a : next === "t" ? 0x09 : next === "\\" ? 0x5c : next === '"' ? 0x22 : null;
			if (mapped !== null) {
				bytes.push(mapped);
				i += 2;
				continue;
			}
		}
		const code = inner.charCodeAt(i);
		if (code <= 0xff) {
			bytes.push(code);
		} else {
			const encoded = new TextEncoder().encode(inner[i]);
			for (const byte of encoded) bytes.push(byte);
		}
		i++;
	}
	return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
}

function displayPath(header: string): string | null {
	let path = header.replace(/^(---|\+\+\+)\s+/, "").replace(/\t.*$/, "").trim();
	path = unquoteGitCStylePath(path);
	if (!path || path === "/dev/null") return null;
	return path.replace(/^[ab]\//, "");
}

/** Turn a unified diff into aligned rows. One changeId is one left/right highlight block. */
export function parseSideBySideDiff(text: string): SideBySideDiff {
	const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
	const rows: SideBySideRow[] = [];
	let beforePath: string | null = null;
	let afterPath: string | null = null;
	let leftNo = 0;
	let rightNo = 0;
	let nextChange = 1;
	let hunkId = -1;
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (hunkId < 0 && line.startsWith("--- ")) {
			beforePath = displayPath(line);
			i++;
			continue;
		}
		if (hunkId < 0 && line.startsWith("+++ ")) {
			afterPath = displayPath(line);
			i++;
			continue;
		}
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			hunkId++;
			leftNo = Number(hunk[1]);
			rightNo = Number(hunk[2]);
			i++;
			continue;
		}
		if (line.startsWith("-") || line.startsWith("+")) {
			while (i < lines.length && (lines[i].startsWith("-") || lines[i].startsWith("+") || lines[i].startsWith("\\"))) {
				const removed: string[] = [];
				const added: string[] = [];
				while (i < lines.length && (lines[i].startsWith("-") || lines[i].startsWith("\\"))) {
					if (lines[i].startsWith("-")) removed.push(lines[i].slice(1));
					i++;
				}
				while (i < lines.length && (lines[i].startsWith("+") || lines[i].startsWith("\\"))) {
					if (lines[i].startsWith("+")) added.push(lines[i].slice(1));
					i++;
				}
				if (removed.length === 0 && added.length === 0) break;
				if (hunkId >= 0) {
					const changeId = nextChange++;
					const count = Math.max(removed.length, added.length);
					for (let row = 0; row < count; row++) {
						const left = row < removed.length ? {lineNo: leftNo++, text: removed[row]} : null;
						const right = row < added.length ? {lineNo: rightNo++, text: added[row]} : null;
						rows.push({left, right, changeId, hunkId});
					}
				}
			}
			continue;
		}
		if (line.startsWith(" ")) {
			if (hunkId >= 0) {
				rows.push({
					left: {lineNo: leftNo++, text: line.slice(1)},
					right: {lineNo: rightNo++, text: line.slice(1)},
					changeId: null,
					hunkId
				});
			}
			i++;
			continue;
		}
		i++;
	}
	return {beforePath, afterPath, rows};
}

export function hunkSource(rows: SideBySideRow[], hunkId: number, side: "left" | "right"): string {
	const parts: string[] = [];
	for (const row of rows) {
		if (row.hunkId !== hunkId) continue;
		const cell = row[side];
		if (cell) parts.push(cell.text);
	}
	return parts.join("\n");
}

export const GIT_LOG_PAGE_SIZE = 200;

export function showWorktreeSelect(count: number): boolean {
	return count > 1;
}

export function branchLabel(input: {
	detached: boolean;
	branch: string | null;
	shortHash: string;
}): string {
	if (input.detached || !input.branch) return input.shortHash;
	return input.branch;
}

export function nextSkip(skip: number, hasMore: boolean): number | null {
	return hasMore ? skip + GIT_LOG_PAGE_SIZE : null;
}
