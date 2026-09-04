import type {ImageOps, PixelBuffer} from "./imageToolsTypes.ts";

export type ApplyImageOpsFn = (src: PixelBuffer, ops: ImageOps) => PixelBuffer | Promise<PixelBuffer>;

export function createImageComputeScheduler(opts: {
	wasmApply?: ApplyImageOpsFn;
	workerApply?: ApplyImageOpsFn;
	onFallback?: () => void;
}): {apply: ApplyImageOpsFn} {
	let wasmDead = !opts.wasmApply;
	let toasted = false;
	return {
		async apply(src, ops) {
			if (!wasmDead && opts.wasmApply) {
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
