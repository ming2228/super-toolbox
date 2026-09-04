import type {ApplyImageOpsFn} from "./imageToolsCompute.ts";
import type {PixelBuffer} from "./imageToolsTypes.ts";
import type {
	ImageToolsWorkerError,
	ImageToolsWorkerRequest,
	ImageToolsWorkerResult
} from "../workers/imageTools.worker.ts";

type WasmPipelineMod = {
	default?: (input?: unknown) => Promise<unknown> | unknown;
	apply_ops: (
		data: Uint8Array,
		width: number,
		height: number,
		opsJson: string
	) => {data: Uint8Array; width: number; height: number};
};

export type ImageToolsWorkerPort = {
	postMessage: (message: unknown, transfer?: Transferable[]) => void;
	terminate?: () => void;
	onmessage: ((ev: MessageEvent<ImageToolsWorkerResult | ImageToolsWorkerError>) => void) | null;
	onerror: ((ev: Event) => void) | null;
};

function transferCopy(bytes: Uint8ClampedArray): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function defaultImageToolsWorker(): ImageToolsWorkerPort {
	return new Worker(new URL("../workers/imageTools.worker.ts", import.meta.url), {type: "module"});
}

export function createWorkerApply(worker: ImageToolsWorkerPort = defaultImageToolsWorker()): ApplyImageOpsFn {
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

export async function createWasmApply(): Promise<ApplyImageOpsFn | undefined> {
	try {
		const specifier = "../wasm/image-pipeline/image_pipeline.js";
		const mod = (await import(/* @vite-ignore */ specifier)) as WasmPipelineMod;
		if (typeof mod.default === "function") await mod.default();
		if (typeof mod.apply_ops !== "function") return undefined;
		return (src, ops) => {
			const res = mod.apply_ops(new Uint8Array(src.data), src.width, src.height, JSON.stringify(ops));
			return {
				data: new Uint8ClampedArray(res.data),
				width: res.width,
				height: res.height
			};
		};
	} catch {
		return undefined;
	}
}
