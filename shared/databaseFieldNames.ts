// Keep real labels addressable even when they look like generated suffixes.
export function uniqueFieldNames(columns: readonly string[], separator = "#"): string[] {
	const reserved = new Set(columns);
	const used = new Set<string>();
	const counts = new Map<string, number>();
	return columns.map((name, i) => {
		const base = name || "列" + (i + 1);
		let key = base;
		let n = counts.get(base) ?? 1;
		if (used.has(key) || (!name && reserved.has(key))) {
			do { key = base + separator + (++n); } while (used.has(key) || reserved.has(key));
		}
		counts.set(base, n);
		used.add(key);
		return key;
	});
}
