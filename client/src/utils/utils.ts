function copyToClipboard(text: string): Promise<void> {
	if (navigator.clipboard && navigator.clipboard.writeText) {
		return navigator.clipboard.writeText(text);
	} else {
		const t = document.createElement("textarea");
		t.style.width = "0";
		t.style.height = "0";
		t.style.position = "absolute";
		t.style.left = "0";
		t.style.top = "0";
		t.style.opacity = "0";
		t.style.pointerEvents = "none";
		t.value = text;
		document.body.appendChild(t);
		t.select();
		document.execCommand("copy");
		return Promise.resolve();
	}
}

export default {copyToClipboard};