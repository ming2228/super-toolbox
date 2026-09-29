import type {GitCommitRow} from "./parse.js";

export type GraphCommit = GitCommitRow & {lane: number; parentLanes: number[]};

export function layoutCommitGraph(commits: GitCommitRow[]): GraphCommit[] {
	const columns: Array<string | null> = [];
	const rows: GraphCommit[] = [];
	for (const commit of commits) {
		let lane = columns.indexOf(commit.hash);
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
			columns[lane] = commit.parents[0];
			parentLanes.push(lane);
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
		rows.push({...commit, lane, parentLanes});
	}
	return rows;
}
