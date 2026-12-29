import type {DownloadPage, DownloadRecord} from "../http/appDownloads.ts";

// 即时通知与后台轮询可能乱序抵达，只有轮询结果可以推进服务端游标。
export function mergeDownloads(records: DownloadRecord[], incoming: DownloadRecord[]) {
	if (!incoming.length) return {merged: records, fresh: []};
	const seen = new Set(records.map(item => item.id));
	const fresh = incoming.filter(item => {
		if (seen.has(item.id)) return false;
		seen.add(item.id);
		return true;
	});
	const merged = fresh.length ? [...fresh, ...records].sort((a, b) => b.id - a.id) : records;
	return {merged, fresh};
}

export const pageSize = 50;

export class DownloadHistory {
	records: DownloadRecord[] = [];
	cursor?: number;
	before?: number;
	clearedThrough = 0;

	receive(incoming: DownloadRecord[]) {
		const {merged, fresh} = mergeDownloads(this.records, incoming.filter(row => row.id > this.clearedThrough));
		this.records = merged;
		return fresh;
	}

	// 即时事件可能早到或晚到，不能用合并后列表的首尾推算任一游标。
	applyPage(page: DownloadPage, older = false) {
		const initial = this.cursor === undefined;
		if (initial || older) this.before = page.hasMore ? page.records.at(-1)?.id : undefined;
		if (!older) this.cursor = page.cursor;
		const fresh = this.receive(page.records);
		return initial || older ? [] : fresh;
	}

	afterClear(cursor: number) {
		const next = new DownloadHistory();
		next.cursor = next.clearedThrough = cursor;
		next.records = this.records.filter(row => row.id > cursor);
		return next;
	}
}
