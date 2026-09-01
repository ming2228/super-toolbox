export type InboxQueueStatus = "pending" | "uploaded" | "failed";

export type InboxUploadPhase = "idle" | "uploading" | "stopping" | "paused";

export const INBOX_QUEUE_STATUS_LABEL: Record<InboxQueueStatus, string> = {
	pending: "未上传",
	uploaded: "已上传",
	failed: "上传失败"
};

export function isUploadableStatus(status: InboxQueueStatus): boolean {
	return status === "pending" || status === "failed";
}

export function uploadableQueueItems<T extends {status: InboxQueueStatus}>(items: T[]): T[] {
	return items.filter((item) => isUploadableStatus(item.status));
}

export function inboxUploadButtonLabel(
	phase: InboxUploadPhase,
	items: Array<{status: InboxQueueStatus}>
): string {
	if (phase === "uploading" || phase === "stopping") return "上传中";
	if (phase === "paused") return "继续上传";
	if (items.some((item) => item.status === "failed")) return "继续上传";
	return "开始上传";
}

export function inboxUploadButtonDisabled(
	phase: InboxUploadPhase,
	items: Array<{status: InboxQueueStatus}>
): boolean {
	if (phase === "uploading" || phase === "stopping") return true;
	return uploadableQueueItems(items).length === 0;
}

export function unfinishedRoundCount<T extends {id: number; status: InboxQueueStatus}>(
	items: T[],
	roundIds: Iterable<number>
): number {
	const idSet = new Set(roundIds);
	return items.filter((item) => idSet.has(item.id) && item.status !== "uploaded").length;
}

export function failUnfinishedRoundItems<T extends {id: number; status: InboxQueueStatus}>(
	items: T[],
	roundIds: Iterable<number>
): T[] {
	const idSet = new Set(roundIds);
	return items.map((item) => {
		if (!idSet.has(item.id) || item.status === "uploaded") return item;
		return {...item, status: "failed" as const};
	});
}

export function resetFailedForRetry<T extends {status: InboxQueueStatus}>(items: T[]): T[] {
	return items.map((item) => (item.status === "failed" ? {...item, status: "pending" as const} : item));
}

export function markInboxQueueStatus<T extends {id: number; status: InboxQueueStatus}>(
	items: T[],
	ids: Iterable<number>,
	status: InboxQueueStatus
): T[] {
	const idSet = new Set(ids);
	return items.map((item) => (idSet.has(item.id) ? {...item, status} : item));
}
