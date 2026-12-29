import {canUseLocalExports, isDesktopApp} from "../http/apiBase.ts";
import type {DownloadRecord} from "../http/appDownloads.ts";
import defaultInstance from "../http/defaultInstance.ts";
import {startBrowserDownload} from "./utils.ts";

/** 数据库可在本机 Web 落盘，其他 Web 下载仍交给浏览器。 */
export async function saveDownload(blob: Blob, filename: string, kind: "export" | "download" | "database" = "export",
	onSaved?: (record: Pick<DownloadRecord, "id" | "name">) => void): Promise<"saved" | "browser" | "failed"> {
	try {
		const localWeb = kind === "database" && !isDesktopApp() && canUseLocalExports();
		if (!isDesktopApp() && !localWeb) {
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
		if (localWeb) {
			const res = await defaultInstance.post<Pick<DownloadRecord, "id" | "name">>(
				"/databaseManager/localExport/save", data, {timeout: 0});
			// 同源开发代理也可能使用回环地址。仅在服务端明确拒绝落盘时改用浏览器下载。
			if (!res.success && res.code === 403 && res.message === "仅限本机 Web 数据库导出") {
				return await saveDownload(blob, filename, "export");
			}
			if (!res.success || !Number.isSafeInteger(res.result?.id) || !res.result?.name) {
				throw new Error(res.message || "文件保存失败");
			}
			onSaved?.(res.result);
			return "saved";
		}
		const path = kind === "download" ? "/appDownloads/save?kind=download" : "/appDownloads/save";
		const res = await defaultInstance.post<DownloadRecord>(path, data, {timeout: 0});
		if (!res.success || !res.result) throw new Error(res.message || "文件保存失败");
		window.dispatchEvent(new CustomEvent<DownloadRecord>("super-toolbox-download", {detail: res.result}));
		onSaved?.(res.result);
		return "saved";
	} catch (error) {
		if (!isDesktopApp()) throw error;
		const detail = error instanceof Error ? error.message : "文件保存失败";
		window.dispatchEvent(new CustomEvent<string>("super-toolbox-download-error", {detail}));
		return "failed";
	}
}
