type RemotePush = {
	upstream: string;
	counts: {ahead: number; behind: number} | null;
	unpushedHashes?: string[];
	pushNotice?: string;
};

// Older servers still annotate each log page. An empty set from a current
// server is authoritative, including immediately after a successful push.
export function sharedPushState<T extends RemotePush>(state: T) {
	const pending = state.unpushedHashes === undefined ? undefined : new Set(state.unpushedHashes);
	const counts = pending && state.counts ? {...state.counts, ahead: pending.size} : state.counts;
	return {...state, counts, pending};
}

export function pendingTarget(state: {pending?: ReadonlySet<string>; upstream: string} | undefined,
	commit: {hash: string; unpushedTo?: string}) {
	if (!state?.pending) return commit.unpushedTo;
	return state.pending.has(commit.hash) ? state.upstream : undefined;
}

export type Revision = {refs: string; worktree: string; stash: string};
export type Changes = ReturnType<typeof changedParts>;

export function changedParts(before: Revision, after: Revision) {
	const refs = before.refs !== after.refs;
	const stash = before.stash !== after.stash;
	return {refs, workspace: refs || before.worktree !== after.worktree, stash};
}

export function retainChecked(files: {path: string; staged: boolean}[], stagedOnly: boolean, checked: string[]) {
	const available = new Set(files.filter(f => !stagedOnly || f.staged).map(f => f.path));
	return checked.filter(path => available.has(path));
}
