import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {createWorkerApply, type ImageToolsWorkerPort} from "./imageToolsRuntime.ts";
import {createDefaultImageOps, type PixelBuffer} from "./imageToolsTypes.ts";

const src: PixelBuffer = {data: new Uint8ClampedArray([1, 2, 3, 255]), width: 1, height: 1};
const ops = createDefaultImageOps("png");

function workerError(): ErrorEvent {
	return Object.assign(new Event("error"), {
		error: new Error("worker failed"), message: "worker failed",
		filename: "imageTools.worker.ts", lineno: 0, colno: 0
	});
}

function fakeWorker(): ImageToolsWorkerPort & {posted: unknown[]; terminated: boolean} {
	const port: ImageToolsWorkerPort & {posted: unknown[]; terminated: boolean} = {
		posted: [],
		terminated: false,
		onmessage: null,
		onerror: null,
		postMessage(message) {
			port.posted.push(message);
		},
		terminate() {
			port.terminated = true;
		}
	};
	return port;
}

describe("createWorkerApply dead worker", () => {
	it("rejects later apply immediately after onerror without posting", async () => {
		const worker = fakeWorker();
		const apply = createWorkerApply(worker);
		worker.onerror?.(workerError());
		await assert.rejects(() => apply(src, ops), /image worker failed/);
		assert.equal(worker.posted.length, 0);
		assert.equal(worker.terminated, true);
	});

	it("rejects in-flight apply on onerror, then rejects the next apply immediately", async () => {
		const worker = fakeWorker();
		const apply = createWorkerApply(worker);
		const inflight = apply(src, ops);
		assert.equal(worker.posted.length, 1);
		worker.onerror?.(workerError());
		await assert.rejects(() => inflight, /image worker failed/);
		const postedAfterError = worker.posted.length;
		await assert.rejects(() => apply(src, ops), /image worker failed/);
		assert.equal(worker.posted.length, postedAfterError);
	});
});
