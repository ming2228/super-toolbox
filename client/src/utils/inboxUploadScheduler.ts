import type {InboxUploadPlan} from "./inboxUploadPlan.ts";

export type InboxWorkUnit =
	| {kind: "zip"; batchId: string}
	| {kind: "chunk"; itemId: number; index: number};

export type InboxSchedulerState = {
	plan: InboxUploadPlan;
	/** zip batch ids already succeeded */
	doneZips: Set<string>;
	/** itemId -> chunk indexes already on server */
	doneChunks: Map<number, Set<number>>;
	/** currently in-flight units (string keys) */
	inFlight: Set<string>;
};

export function workUnitKey(unit: InboxWorkUnit): string {
	if (unit.kind === "zip") {
		return `zip:${unit.batchId}`;
	}
	return `chunk:${unit.itemId}:${unit.index}`;
}

function nextChunkForLarge(
	plan: InboxUploadPlan,
	itemId: number,
	doneChunks: Map<number, Set<number>>,
	inFlight: Set<string>,
	selected: Set<string>
): InboxWorkUnit | null {
	const large = plan.larges.find((entry) => entry.itemId === itemId);
	if (!large) return null;

	const done = doneChunks.get(itemId);
	for (let index = 0; index < large.chunkCount; index++) {
		const key = `chunk:${itemId}:${index}`;
		if (done?.has(index) || inFlight.has(key) || selected.has(key)) {
			continue;
		}
		return {kind: "chunk", itemId, index};
	}
	return null;
}

export function fillInboxWorkSlots(
	state: InboxSchedulerState,
	maxInFlight = 4
): InboxWorkUnit[] {
	const slots = maxInFlight - state.inFlight.size;
	if (slots <= 0) return [];

	const result: InboxWorkUnit[] = [];
	const selected = new Set<string>();

	while (result.length < slots) {
		let added = false;

		for (const entry of state.plan.order) {
			if (result.length >= slots) break;

			if (entry.kind === "zip") {
				const key = `zip:${entry.id}`;
				if (
					state.doneZips.has(entry.id) ||
					state.inFlight.has(key) ||
					selected.has(key)
				) {
					continue;
				}
				result.push({kind: "zip", batchId: entry.id});
				selected.add(key);
				added = true;
				continue;
			}

			const chunk = nextChunkForLarge(
				state.plan,
				entry.itemId,
				state.doneChunks,
				state.inFlight,
				selected
			);
			if (chunk) {
				result.push(chunk);
				selected.add(workUnitKey(chunk));
				added = true;
			}
		}

		if (!added) break;
	}

	return result;
}
