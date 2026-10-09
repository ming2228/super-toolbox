import type {StaticSitePlan, StaticSiteResult} from "../shared/cosStaticSite.js";

export type StagedSiteFile = {path: string; filePath: string};
export interface StaticSiteStorage {
	list(prefix: string, marker?: string): Promise<{keys: string[]; nextMarker?: string}>;
	upload(file: StagedSiteFile, key: string, headers: Record<string, string>, signal?: AbortSignal): Promise<void>;
	remove(keys: string[]): Promise<Array<{key: string; message: string}>>;
}
import {resolveStaticSiteHeaders} from "../shared/cosStaticSite.js";

export async function deployStaticSite({plan, files, storage, signal}: {
	plan: StaticSitePlan; files: StagedSiteFile[]; storage: StaticSiteStorage; signal?: AbortSignal;
}): Promise<StaticSiteResult> {
	const fileMap = new Map(files.map(file => [file.path, file]));
	if (files.length !== plan.files.length || fileMap.size !== files.length || plan.files.some(f => !fileMap.has(f.path))) {
		throw Object.assign(new Error("网站文件不完整，请重新选择文件夹"), {statusCode: 400});
	}
	const oldKeys = new Set<string>();
	if (plan.cleanup) {
		let marker: string | undefined;
		const markers = new Set<string>();
		do {
			if (signal?.aborted) throw new Error("上传已取消");
			const page = await storage.list(plan.Prefix, marker);
			for (const key of page.keys) {
				if (!key.startsWith(plan.Prefix)) throw new Error("旧文件列表超出上传目录，已停止上传");
				if (key !== plan.Prefix) oldKeys.add(key);
			}
			marker = page.nextMarker;
			if (marker && markers.has(marker)) throw new Error("旧文件分页异常，已停止上传");
			if (marker) markers.add(marker);
		} while (marker);
	}
	const result: StaticSiteResult = {uploadSuccess: true, files: [], deletedCount: 0, cleanupErrors: [], cleanupSkipped: !plan.cleanup};
	// Publish HTML after its dependencies have been uploaded.
	const ordered = [...plan.files].sort((a, b) => Number(/\.html?$/i.test(a.path)) - Number(/\.html?$/i.test(b.path)));
	for (const file of ordered) {
		const key = plan.Prefix + file.path;
		if (signal?.aborted) {
			result.files.push({path: file.path, key, status: "skipped", message: "上传已取消"});
			result.uploadSuccess = false;
			continue;
		}
		try {
			await storage.upload(fileMap.get(file.path)!, key, resolveStaticSiteHeaders(plan.headers, file.headers), signal);
			result.files.push({path: file.path, key, status: "success"});
		} catch (err) {
			result.files.push({path: file.path, key, status: "error", message: err instanceof Error ? err.message : "上传失败"});
			result.uploadSuccess = false;
		}
	}
	if (signal?.aborted) result.uploadSuccess = false;
	if (!result.uploadSuccess || !plan.cleanup) {
		result.cleanupSkipped = true;
		return result;
	}
	const newKeys = new Set(plan.files.map(file => plan.Prefix + file.path));
	const deleteKeys = [...oldKeys].filter(key => !newKeys.has(key));
	for (let offset = 0; offset < deleteKeys.length; offset += 1000) {
		const batch = deleteKeys.slice(offset, offset + 1000);
		if (signal?.aborted) {
			result.cleanupErrors.push(...batch.map(key => ({key, message: "清理已取消"})));
			continue;
		}
		let failures: Array<{key: string; message: string}>;
		try {
			failures = await storage.remove(batch);
		} catch (err) {
			failures = batch.map(key => ({key, message: err instanceof Error ? err.message : "删除失败"}));
		}
		result.cleanupErrors.push(...failures);
		result.deletedCount += batch.length - failures.length;
	}
	return result;
}
