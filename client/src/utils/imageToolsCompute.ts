import type {ImageOps, PixelBuffer} from "./imageToolsTypes.ts";

export type ApplyImageOpsFn = (src: PixelBuffer, ops: ImageOps) => PixelBuffer | Promise<PixelBuffer>;

/** Serialize preview jobs and skip queued work superseded by a newer edit. */
export function createImageJobQueue(): {enqueue: (job: () => Promise<void>, isCurrent: () => boolean) => Promise<void>} {
	let tail = Promise.resolve();
	return {enqueue(job, isCurrent) {
		const result = tail.then(() => isCurrent() ? job() : undefined);
		tail = result.catch(() => {});
		return result;
	}};
}
