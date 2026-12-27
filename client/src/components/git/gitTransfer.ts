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

type FetchResult = {success:boolean; message:string; result?: {fetched?:string; url?:string}};

// The source takes a slot too. Keep warnings in the menu's order, regardless of completion order.
export async function fetchRemotes(remotes: Destination[], source: string | undefined,
	fetchOne: (item: Destination, selected: boolean) => Promise<FetchResult | undefined>) {
	const queue = [...new Map(remotes.map(item => [item.name, item])).values()];
	const selected = queue.find(item => item.name === source);
	if (selected) queue.unshift(...queue.splice(queue.indexOf(selected), 1));
	const warnings: string[] = [];
	let target: FetchResult | undefined;
	let next = 0;
	async function worker() {
		while (next < queue.length) {
			const index = next++;
			const item = queue[index];
			let response: FetchResult | undefined;
			try {
				response = item.url ? await fetchOne(item, item === selected) : {success:false, message:"地址不受支持"};
			} catch {
				response = {success:false, message:"抓取请求失败"};
			}
			response ??= {success:false, message:"已取消抓取"};
			if (item === selected) target = response;
			else if (!response.success) warnings[index] = item.name + " · " + response.message;
		}
	}
	await Promise.all(Array.from({length:Math.min(3, queue.length)}, worker));
	return {warnings:warnings.filter(Boolean), target};
}

// Each prompt owns its resolver until the user answers. Network operations remain independent.
export function promptQueue() {
	let tail = Promise.resolve();
	return function enqueue<T>(open: () => Promise<T>) {
		const result = tail.then(open);
		tail = result.then(() => {}, () => {});
		return result;
	};
}
