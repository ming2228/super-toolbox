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
