export function isTextTruncated(el: HTMLElement | null): boolean {
	if (!el) return false;
	return el.scrollWidth > el.clientWidth;
}
