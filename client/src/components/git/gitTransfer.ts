export type Destination = {name: string; url: string | null};
export type Target = Destination & {branch: string; ref: string; cached: boolean};
export type TransferState = {
	current: string; head: string; upstream: string; pushRemote?: string | null;
	remotes: Destination[];
	branches: {remote: string; branch: string; hash: string}[];
	counts: {ahead: number; behind: number} | null;
};

export function transferTargets(state: TransferState) {
	const {current, upstream, remotes, branches, pushRemote} = state;
	const targets = remotes.map(remote => {
		const branch = upstream.startsWith(remote.name + "/") ? upstream.slice(remote.name.length + 1) : current;
		return {...remote, branch, ref: remote.name + "/" + branch,
			cached: branches.some(b => b.remote === remote.name && b.branch === branch)};
	});
	const pull = targets.find(item => item.ref === upstream);
	// Never silently substitute a different remote after a configured target is removed.
	const push = pushRemote === null ? undefined : pushRemote ? targets.find(item => item.name === pushRemote)
		: upstream ? pull : targets.find(item => item.name === "origin") ?? (targets.length === 1 ? targets[0] : undefined);
	return {targets, pull, push};
}

export function transferBody(state: TransferState, target: Target, temporary: boolean) {
	return {current: state.current, head: state.head, remote: target.name, url: target.url,
		branch: target.branch, confirm: target.ref, temporary};
}

// The pull request itself fetches the chosen source, last. Never forward credentials to secondary remotes.
export async function fetchOthers(remotes: Destination[], source: string | undefined,
	fetchOne: (item: Destination) => Promise<{success: boolean; message: string}>) {
	const warnings: string[] = [];
	for (const item of remotes) {
		if (item.name === source) continue;
		const result = item.url ? await fetchOne(item) : {success: false, message: "地址不受支持"};
		if (!result.success) warnings.push(item.name + " · " + result.message);
	}
	return warnings;
}
