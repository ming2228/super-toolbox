export type RemoteBranch = {remote: string; branch: string; hash: string};
export type BranchSnapshot = {
	counts?: {ahead: number; behind: number} | null;
	repoId: string;
	worktree?: string;
	branches: RemoteBranch[];
	tracking: {local: string; upstream: string}[];
	remotes: {name: string; url: string | null}[];
};

export function remoteGroups(branches: RemoteBranch[], filter: string) {
	const groups = new Map<string, RemoteBranch[]>();
	const query = filter.trim().toLowerCase();
	for (const item of branches) {
		if (!`${item.remote}/${item.branch}`.toLowerCase().includes(query)) continue;
		const group = groups.get(item.remote);
		if (group) group.push(item);
		else groups.set(item.remote, [item]);
	}
	return groups;
}

export function trackedLocal(target: RemoteBranch, tracking: BranchSnapshot["tracking"], current: string | null) {
	const locals = tracking.filter(item => item.upstream === `${target.remote}/${target.branch}`).map(item => item.local);
	if (current && locals.includes(current)) return current;
	return locals.includes(target.branch) ? target.branch : locals[0];
}

export function deletionTarget(data: BranchSnapshot | undefined, local: string | undefined) {
	if (!data || !local) return;
	const upstream = data.tracking.find(item => item.local === local)?.upstream;
	if (!upstream) return;
	const target = data.branches.find(item => item.remote + "/" + item.branch === upstream);
	const url = target && data.remotes.find(entry => entry.name === target.remote)?.url;
	if (target && url) return {...target, url};
}
