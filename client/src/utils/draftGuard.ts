// Check the same live draft state before changing the session and before leaving the page.
// A cancelled navigation cannot undo a login or logout already accepted by the server.
const checks = new Set<() => boolean>();

export function guardDraft(isDirty: () => boolean) {
	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (!isDirty()) return;
		event.preventDefault();
		event.returnValue = "";
	};
	checks.add(isDirty);
	window.addEventListener("beforeunload", beforeUnload);
	return () => {
		checks.delete(isDirty);
		window.removeEventListener("beforeunload", beforeUnload);
	};
}

export function accountChangeWarning(): string {
	for (const isDirty of checks) {
		if (isDirty()) return "还有未保存的草稿，请先保存再切换服务、切换账号、重置密码或退出登录。";
	}
	return "";
}
