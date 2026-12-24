import {recordBrowserDownload} from "./browserDownloads.ts";

export async function copyToClipboard(text: string): Promise<void> {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return;
		}
	} catch {
		// http://LAN IP is not a secure context; Clipboard API is often blocked
	}
	fallbackCopy(text);
}

function fallbackCopy(text: string): void {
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
	const ok = document.execCommand("copy");
	document.body.removeChild(t);
	if (!ok) {
		throw new Error("copy failed");
	}
}

export function startBrowserDownload(url: string, filename?: string): void {
	const a = document.createElement("a");
	a.href = url;
	if (filename) a.download = filename;
	a.rel = "noopener";
	a.style.display = "none";
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	recordBrowserDownload(filename);
}

export default {copyToClipboard, startBrowserDownload};
