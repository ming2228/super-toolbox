export function layoutCommitGraph<T extends {hash: string; parents: string[]}>(commits: T[]) {
	const columns: Array<string | null> = [];
	const rows: Array<T & {lane: number; parentLanes: number[]; incoming: boolean; through: number[]}> = [];
	for (const commit of commits) {
		let lane = columns.indexOf(commit.hash);
		const incoming = lane !== -1;
		const through = columns.flatMap((hash, i) => hash && i !== lane ? [i] : []);
		if (lane === -1) {
			const free = columns.indexOf(null);
			lane = free === -1 ? columns.length : free;
			if (free === -1) columns.push(commit.hash);
			else columns[lane] = commit.hash;
		}
		const parentLanes: number[] = [];
		if (commit.parents.length === 0) {
			columns[lane] = null;
		} else {
			const first = commit.parents[0];
			const existing = columns.indexOf(first);
			if (existing !== -1 && existing !== lane) {
				columns[lane] = null;
				parentLanes.push(existing);
			} else {
				columns[lane] = first;
				parentLanes.push(lane);
			}
			for (let i = 1; i < commit.parents.length; i++) {
				const parent = commit.parents[i];
				let slot = columns.indexOf(parent);
				if (slot === -1) {
					const free = columns.indexOf(null);
					slot = free === -1 ? columns.length : free;
					if (free === -1) columns.push(parent);
					else columns[slot] = parent;
				}
				parentLanes.push(slot);
			}
		}
		rows.push({...commit, lane, parentLanes, incoming, through});
	}
	return rows;
}
