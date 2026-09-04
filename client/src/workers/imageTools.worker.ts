import {applyImageOps} from "../utils/imageToolsPipeline.ts";
import type {ImageOps} from "../utils/imageToolsTypes.ts";

export type ImageToolsWorkerRequest = {
	type: "apply";
	id: string;
	data: ArrayBuffer;
	width: number;
	height: number;
	ops: ImageOps;
};

export type ImageToolsWorkerResult = {
	type: "result";
	id: string;
	data: ArrayBuffer;
	width: number;
	height: number;
};

export type ImageToolsWorkerError = {
	type: "error";
	id: string;
	message: string;
};

type WorkerScope = {
	postMessage(message: ImageToolsWorkerResult | ImageToolsWorkerError, transfer?: Transferable[]): void;
};

const workerScope = self as unknown as WorkerScope;

self.onmessage = (ev: MessageEvent<ImageToolsWorkerRequest>) => {
	const msg = ev.data;
	if (msg.type !== "apply") return;
	try {
		const out = applyImageOps(
			{data: new Uint8ClampedArray(msg.data), width: msg.width, height: msg.height},
			msg.ops
		);
		const copy = out.data.buffer.slice(out.data.byteOffset, out.data.byteOffset + out.data.byteLength);
		workerScope.postMessage(
			{type: "result", id: msg.id, data: copy as ArrayBuffer, width: out.width, height: out.height},
			[copy as ArrayBuffer]
		);
	} catch (e) {
		workerScope.postMessage({
			type: "error",
			id: msg.id,
			message: e instanceof Error ? e.message : String(e)
		});
	}
};
