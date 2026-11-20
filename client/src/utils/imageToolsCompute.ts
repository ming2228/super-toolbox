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

export function createImageComputeScheduler(opts: {
	wasmApply?: ApplyImageOpsFn;
	workerApply?: ApplyImageOpsFn;
	onFallback?: () => void;
}): {apply: ApplyImageOpsFn} {
	let wasmDead = !opts.wasmApply;
	let toasted = false;
	return {
		async apply(src, ops) {
			// Existing WASM builds cannot deserialize the new enum, even when trim is disabled.
			// They also ignore color replacement fields, so use the worker whenever rules exist.
			if (ops.trim.mode !== "color" && !ops.colorReplace?.rules.length && !wasmDead && opts.wasmApply) {
				try {
					return await opts.wasmApply(src, ops);
				} catch {
					wasmDead = true;
					if (!toasted) {
						toasted = true;
						opts.onFallback?.();
					}
				}
			}
			if (!opts.workerApply) throw new Error("image compute unavailable");
			return await opts.workerApply(src, ops);
		}
	};
}
