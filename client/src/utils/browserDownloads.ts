import {isDesktopApp, webOrigin} from "../http/apiBase.ts";
import {isLocalRunnerService} from "../http/serviceContext.ts";
import {userStorage} from "./userStorage.ts";

export type BrowserDownload = {name: string; createdAt: number};
export const browserDownloadLimit = 100;
export const browserDownloadsChanged = "super-toolbox-browser-downloads-changed";
const key = "browser-downloads:v1";

export function browserDownloads(): BrowserDownload[] {
	try {
		const records = JSON.parse(userStorage.getItem(key) ?? "[]");
		if (!Array.isArray(records)) return [];
		return records.slice(0, browserDownloadLimit)
			.filter(item => typeof item?.name === "string" && Number.isFinite(item.createdAt))
			.map(({name, createdAt}) => ({name, createdAt}));
	} catch {
		return [];
	}
}

// 只记录建议文件名。下载地址可能包含临时凭据，浏览器也不会返回实际保存路径。
export function recordBrowserDownload(filename?: string) {
	if (isDesktopApp() || !webOrigin || !isLocalRunnerService()) return;
	const file = filename?.trim() ?? "";
	const name = /^(?:[a-z][\w+.-]*:|\/\/)/i.test(file) ? "" : file.split(/[?#]/, 1)[0].split(/[/\\]/).pop();
	try {
		const records = [{name: name?.slice(0, 255) || "未命名文件", createdAt: Date.now()}, ...browserDownloads()];
		userStorage.setItem(key, JSON.stringify(records.slice(0, browserDownloadLimit)));
		window.dispatchEvent(new Event(browserDownloadsChanged));
	} catch { /* 禁用存储或空间不足时仍可下载。 */ }
}

export function clearBrowserDownloads() {
	userStorage.removeItem(key);
}
