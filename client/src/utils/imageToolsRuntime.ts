import type {ApplyImageOpsFn} from "./imageToolsCompute.ts";
import type {PixelBuffer} from "./imageToolsTypes.ts";
import type {
	ImageToolsWorkerError,
	ImageToolsWorkerRequest,
	ImageToolsWorkerResult
} from "../workers/imageTools.worker.ts";

export type ImageToolsWorkerPort = {
	postMessage: Worker["postMessage"];
	terminate?: () => void;
	onmessage: ((ev: MessageEvent<ImageToolsWorkerResult | ImageToolsWorkerError>) => void) | null;
	onerror: ((ev: ErrorEvent) => void) | null;
};

function transferCopy(bytes: Uint8ClampedArray): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export function createWorkerApply(worker: ImageToolsWorkerPort): ApplyImageOpsFn {
	const pending = new Map<
		string,
		{resolve: (value: PixelBuffer) => void; reject: (reason: Error) => void}
	>();
	let seq = 0;
	let dead = false;

	const fail = () => new Error("image worker failed");

	const markDead = () => {
		if (dead) return;
		dead = true;
		const err = fail();
		for (const waiter of pending.values()) waiter.reject(err);
		pending.clear();
		worker.terminate?.();
	};

	worker.onmessage = (ev: MessageEvent<ImageToolsWorkerResult | ImageToolsWorkerError>) => {
		const msg = ev.data;
		const waiter = pending.get(msg.id);
		if (!waiter) return;
		pending.delete(msg.id);
		if (msg.type === "error") {
			waiter.reject(new Error(msg.message));
			return;
		}
		waiter.resolve({
			data: new Uint8ClampedArray(msg.data),
			width: msg.width,
			height: msg.height
		});
	};

	worker.onerror = () => {
		markDead();
	};

	return (src, ops) => {
		if (dead) return Promise.reject(fail());
		const id = String(++seq);
		return new Promise((resolve, reject) => {
			pending.set(id, {resolve, reject});
			const data = transferCopy(src.data);
			const req: ImageToolsWorkerRequest = {
				type: "apply",
				id,
				data,
				width: src.width,
				height: src.height,
				ops
			};
			worker.postMessage(req, [data]);
		});
	};
}
