import type {HttpLoadtestStep} from "../../http/httpClient.ts";

export const LOADTEST_AUTOSAVE_MS = 400;

export type LoadtestPersistSnapshot = {
	name: string;
	vuTarget: number;
	rampSeconds: number;
	durationSeconds: number | null;
	maxRequests: number | null;
	steps: HttpLoadtestStep[];
};

export function loadtestPersistKey(s: LoadtestPersistSnapshot): string {
	return JSON.stringify({
		name: s.name,
		vuTarget: s.vuTarget,
		rampSeconds: s.rampSeconds,
		durationSeconds: s.durationSeconds,
		maxRequests: s.maxRequests,
		steps: s.steps.map((step, sortOrder) => ({
			id: step.id,
			kind: step.kind,
			sortOrder,
			requestId: step.requestId,
			caseId: step.caseId,
			name: step.name,
			method: step.method,
			url: step.url,
			path: step.path,
			query: step.query,
			headers: step.headers,
			formItems: step.formItems,
			bodyMode: step.bodyMode,
			bodyText: step.bodyText,
			authMode: step.authMode,
			auth: step.auth,
			timeoutMs: step.timeoutMs,
			preOps: step.preOps,
			assertions: step.assertions,
			preRun: step.preRun,
			postOps: step.postOps,
			postRun: step.postRun
		}))
	});
}

export function shouldAutosave(opts: {loading: boolean; lastKey: string; nextKey: string}): boolean {
	if (opts.loading) return false;
	return opts.lastKey !== opts.nextKey;
}

export function shouldNotifyLoadtestRename(prevName: string, nextName: string): boolean {
	return prevName !== nextName;
}

export function lastSavedKeyAfterPersist(opts: {
	silent: boolean;
	local: LoadtestPersistSnapshot;
	server: LoadtestPersistSnapshot;
}): string {
	return loadtestPersistKey(opts.silent ? opts.local : opts.server);
}
