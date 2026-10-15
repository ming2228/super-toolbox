export type ConflictBlock = {start: number; end: number; ours: string; theirs: string; base?: string};

export function conflictBlocks(text: string, markerSize = 7): ConflictBlock[] {
	const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	const blocks: ConflictBlock[] = [];
	let offset = 0;
	for (let i = 0; i < lines.length; i++) {
		const open = /^(<+)(?:[ \t].*)?\r?\n?$/.exec(lines[i]);
		if (!open || open[1].length < markerSize) {offset += lines[i].length; continue;}
		const size = open[1].length;
		let separator = -1, base = -1, end = -1;
		for (let j = i + 1; j < lines.length; j++) {
			const line = lines[j].replace(/\r?\n$/, "");
			if (line === "=".repeat(size)) separator = j;
			if (line.startsWith("|".repeat(size)) && separator < 0) base = j;
			if (line.startsWith(">".repeat(size)) && separator >= 0) {end = j; break;}
		}
		if (end < 0 || separator < 0) {offset += lines[i].length; continue;}
		const length = lines.slice(i, end + 1).join("").length;
		blocks.push({start: offset, end: offset + length, ours: lines.slice(i + 1, base >= 0 ? base : separator).join(""), theirs: lines.slice(separator + 1, end).join(""), base: base >= 0 ? lines.slice(base + 1, separator).join("") : undefined});
		offset += length;
		i = end;
	}
	return blocks;
}

export function chooseConflict(text: string, index: number, choice: "ours" | "theirs" | "both", markerSize = 7) {
	const block = conflictBlocks(text, markerSize)[index];
	if (!block) return text;
	const replacement = choice === "ours" ? block.ours : choice === "theirs" ? block.theirs : block.ours + block.theirs;
	return text.slice(0, block.start) + replacement + text.slice(block.end);
}
