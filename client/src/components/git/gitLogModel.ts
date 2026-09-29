export type GitMainTab = "log";

export const GIT_LOG_PAGE_SIZE = 200;

export function showWorktreeSelect(count: number): boolean {
	return count > 1;
}

export function branchLabel(input: {
	detached: boolean;
	branch: string | null;
	shortHash: string;
}): string {
	if (input.detached || !input.branch) return input.shortHash;
	return input.branch;
}

export function nextSkip(skip: number, hasMore: boolean): number | null {
	return hasMore ? skip + GIT_LOG_PAGE_SIZE : null;
}
