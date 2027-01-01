// Check the same live draft state before changing the session and before leaving the page.
// A cancelled navigation cannot undo a login or logout already accepted by the server.
const checks = new Map<() => boolean, string>();

export function guardDraft(isDirty: () => boolean, warning = "还有未保存的草稿，请先保存再切换服务、切换账号、重置密码或退出登录。") {
	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (!isDirty()) return;
		event.preventDefault();
		event.returnValue = "";
	};
	checks.set(isDirty,warning);
	window.addEventListener("beforeunload", beforeUnload);
	return () => {
		checks.delete(isDirty);
		window.removeEventListener("beforeunload", beforeUnload);
	};
}

export function accountChangeWarning(): string {
	for (const [isDirty,warning] of checks) {
		if (isDirty()) return warning;
	}
	return "";
}
