type Match = {rank: number; ranges: number[]};

// CodeMirror highlights UTF-16 offsets in the original label, including
// separate spans when a query skips separators or letters.
function spans(positions: number[], rank: number): Match {
	const ranges: number[] = [];
	for (const pos of positions) {
		if (ranges.at(-1) === pos) ranges[ranges.length - 1]++;
		else ranges.push(pos, pos + 1);
	}
	return {rank, ranges};
}

export function mysqlMatch(label: string, query: string): Match | undefined {
	if (!query) return {rank: 0, ranges: []};
	const name = label.toLowerCase();
	if (query.length > name.length) return;
	const start = name.indexOf(query);
	if (start === 0) return {rank: name === query ? 0 : 1, ranges: [0, query.length]};
	if (query.length === 1) return start < 0 ? undefined : {rank: 3, ranges: [start, start + 1]};

	// Try the compact prefix before a literal substring. Keep explicit
	// separators in the query significant when falling back to subsequences.
	if (/[_ ]/.test(name) && !/[_ ]/.test(query)) {
		const offset = name.replace(/[_ ]/g, "").indexOf(query);
		if (offset === 0 || (offset > 0 && start < 0)) {
			const positions: number[] = [];
			for (let i = 0, n = 0; positions.length < query.length; i++) {
				if (name[i] !== "_" && name[i] !== " " && n++ >= offset) positions.push(i);
			}
			return spans(positions, offset ? 4 : 2);
		}
	}
	if (start >= 0) return {rank: 3, ranges: [start, start + query.length]};
	const initials: number[] = [];
	const letters: number[] = [];
	for (let i = 0; i < name.length; i++) {
		if (name[i] === query[letters.length]) letters.push(i);
		if ((i === 0 || name[i - 1] === "_" || name[i - 1] === " ") && name[i] === query[initials.length]) {
			initials.push(i);
			if (initials.length === query.length) return spans(initials, 5);
		}
	}
	if (letters.length === query.length) return spans(letters, 6);
}
