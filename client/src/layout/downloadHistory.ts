import type {DownloadRecord} from "../http/appDownloads.ts";

// 即时通知与后台轮询可能乱序抵达，只有轮询结果可以推进服务端游标。
export function mergeDownloads(records: DownloadRecord[], incoming: DownloadRecord[]) {
	const seen = new Set(records.map(item => item.id));
	const fresh = incoming.filter(item => {
		if (seen.has(item.id)) return false;
		seen.add(item.id);
		return true;
	});
	const merged = fresh.length ? [...fresh, ...records].sort((a, b) => b.id - a.id) : records;
	return {merged, fresh};
}
