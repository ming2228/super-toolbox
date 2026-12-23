import {isDesktopApp} from "../http/apiBase.ts";
import type {DownloadRecord} from "../http/appDownloads.ts";
import defaultInstance from "../http/defaultInstance.ts";
import {startBrowserDownload} from "./utils.ts";

/** 桌面端等待实际落盘，浏览器只能确认下载已发起。 */
export async function saveDownload(blob: Blob, filename: string, kind: "export" | "download" = "export") {
	try {
		if (!isDesktopApp()) {
			const url = URL.createObjectURL(blob);
			try {
				startBrowserDownload(url, filename);
			} finally {
				setTimeout(() => URL.revokeObjectURL(url), 1000);
			}
			return "browser";
		}

		const data = new FormData();
		data.append("file", blob, filename);
		const path = kind === "download" ? "/appDownloads/save?kind=download" : "/appDownloads/save";
		const res = await defaultInstance.post<DownloadRecord>(path, data, {timeout: 0});
		if (!res.success || !res.result) throw new Error(res.message || "文件保存失败");
		window.dispatchEvent(new CustomEvent<DownloadRecord>("node-tools-download", {detail: res.result}));
		return "saved";
	} catch (error) {
		if (!isDesktopApp()) throw error;
		const detail = error instanceof Error ? error.message : "文件保存失败";
		window.dispatchEvent(new CustomEvent<string>("node-tools-download-error", {detail}));
		return "failed";
	}
}
