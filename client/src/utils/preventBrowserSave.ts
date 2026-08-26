/** 拦截系统「保存网页」快捷键：Windows/Linux Ctrl+S，macOS ⌘S。 */
function isSaveShortcut(e: KeyboardEvent): boolean {
	if (e.altKey) return false;
	if (!e.ctrlKey && !e.metaKey) return false;
	return e.key.toLowerCase() === "s" || e.code === "KeyS";
}

function onKeyDown(e: KeyboardEvent) {
	if (!isSaveShortcut(e)) return;
	e.preventDefault();
}

export function preventBrowserSaveShortcut() {
	window.addEventListener("keydown", onKeyDown, true);
}
