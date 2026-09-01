export const INBOX_CHUNK_SIZE = 8 * 1024 * 1024;
export const INBOX_ZIP_BATCH_MAX = 32 * 1024 * 1024;

export type InboxPlanItem = {id: number; relativePath: string; size: number};

export type InboxZipBatch = {
	id: string;
	itemIds: number[];
	entries: Array<{id: number; relativePath: string; size: number}>;
};

export type InboxLargePlan = {
	itemId: number;
	relativePath: string;
	size: number;
	chunkCount: number;
};

export type InboxUploadPlanOrderEntry =
	| {kind: "zip"; id: string}
	| {kind: "large"; itemId: number};

export type InboxUploadPlan = {
	zips: InboxZipBatch[];
	larges: InboxLargePlan[];
	order: InboxUploadPlanOrderEntry[];
};

export function chunkCountForSize(size: number, chunkSize = INBOX_CHUNK_SIZE): number {
	if (size === 0) return 1;
	return Math.ceil(size / chunkSize);
}

export function planInboxUploads(items: InboxPlanItem[]): InboxUploadPlan {
	const zips: InboxZipBatch[] = [];
	const larges: InboxLargePlan[] = [];
	const order: InboxUploadPlanOrderEntry[] = [];
	let zipIndex = 0;
	let currentBatch: InboxZipBatch | null = null;
	let currentBytes = 0;

	const sealZip = () => {
		if (currentBatch) {
			zips.push(currentBatch);
			order.push({kind: "zip", id: currentBatch.id});
			currentBatch = null;
			currentBytes = 0;
		}
	};

	for (const item of items) {
		if (item.size > INBOX_CHUNK_SIZE) {
			sealZip();
			larges.push({
				itemId: item.id,
				relativePath: item.relativePath,
				size: item.size,
				chunkCount: chunkCountForSize(item.size)
			});
			order.push({kind: "large", itemId: item.id});
			continue;
		}

		if (currentBatch && currentBytes + item.size > INBOX_ZIP_BATCH_MAX) {
			sealZip();
		}

		if (!currentBatch) {
			currentBatch = {
				id: `z${zipIndex++}`,
				itemIds: [],
				entries: []
			};
		}

		currentBatch.itemIds.push(item.id);
		currentBatch.entries.push({
			id: item.id,
			relativePath: item.relativePath,
			size: item.size
		});
		currentBytes += item.size;
	}

	sealZip();

	return {zips, larges, order};
}
