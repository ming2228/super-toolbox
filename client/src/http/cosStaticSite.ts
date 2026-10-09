import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";
import type {StaticSitePlan, StaticSiteResult} from "../../../server/src/shared/cosStaticSite.ts";

export function uploadStaticSite(plan: StaticSitePlan, files: File[], signal: AbortSignal, onProgress: (percent: number) => void) {
	const data = new FormData();
	data.append("manifest", JSON.stringify(plan));
	files.forEach((file, index) => data.append(`file-${index}`, file));
	return defaultInstance.post<StaticSiteResult>(apiUrl("/tencentCos/staticSite/upload"), data, {
		timeout: 0, signal,
		onUploadProgress: event => {if (event.total) onProgress(Math.round(event.loaded / event.total * 100));}
	});
}
