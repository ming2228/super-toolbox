const textInputTypes = new Set(["text", "search", "email", "password", "tel", "url", "number"]);

function onKeyDown(event: KeyboardEvent) {
	if (event.defaultPrevented || event.isComposing || event.altKey || (!event.ctrlKey && !event.metaKey)) return;
	const key = event.key.toLowerCase();
	if (key === "s" || event.code === "KeyS") {
		event.preventDefault();
		return;
	}
	if (event.shiftKey || (key !== "a" && event.code !== "KeyA")) return;
	const target = event.composedPath()[0];
	if (target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && textInputTypes.has(target.type)) ||
		(target instanceof HTMLElement && target.isContentEditable)) return;
	event.preventDefault();
}

export function preventBrowserPageShortcuts() {
	document.documentElement.addEventListener("keydown", onKeyDown);
}
