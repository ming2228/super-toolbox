import {useEffect, useEffectEvent, useRef} from "react";
import git from "../../http/git.ts";
import {locationIssue} from "./gitLocation.ts";
import {useKeepAliveActive} from "../../layout/keepAliveActive.ts";
import {changedParts, type Revision, type Changes} from "./gitRefresh.ts";

export function useGitWatch(id: string | null, worktree: string | undefined, busy: boolean, update: (changes: Changes) => void, onLocationError: () => void, listing?: Revision) {
	const active = useKeepAliveActive();
	const baseline = useRef<{id: string; worktree?: string; revision: Revision} | null>(null);
	const paused = useEffectEvent(() => busy);
	const notify = useEffectEvent(update);
	const reloadLocation = useEffectEvent(onLocationError);
	useEffect(() => {
		if (!active || !id) return;
		const controller = new AbortController();
		let pending = false;
		let lastCheck = 0;
		async function check() {
			if (!id || pending || document.hidden || paused() || (listing && Date.now() - lastCheck < 15_000)) return;
			pending = true;
			lastCheck = Date.now();
			try {
				const result = await git.revision(id, worktree, controller.signal, !!listing);
				if (controller.signal.aborted || paused()) return;
				if (!result.success && locationIssue(result.result)) {
					reloadLocation();
					return;
				}
				if (result.code === 413) {
					notify({workspace:true, refs:false, stash:false});
					return;
				}
				if (!result.success || !result.result) return;
				const last = baseline.current;
				baseline.current = {id, worktree, revision: result.result};
				if (last?.id !== id || last.worktree !== worktree) return;
				const changes = changedParts(last.revision, result.result);
				if (changes.workspace || changes.stash) notify(changes);
			} finally {
				pending = false;
			}
		}
		if (listing) baseline.current = {id, worktree, revision:listing};
		else void check();
		const timer = window.setInterval(check, listing ? 30_000 : 3000);
		window.addEventListener("focus", check);
		document.addEventListener("visibilitychange", check);
		return () => {
			controller.abort();
			window.clearInterval(timer);
			window.removeEventListener("focus", check);
			document.removeEventListener("visibilitychange", check);
		};
	}, [id, worktree, active, listing]);
}
