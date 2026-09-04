import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {createImageComputeScheduler} from "./imageToolsCompute.ts";
import {createDefaultImageOps, type PixelBuffer} from "./imageToolsTypes.ts";

const src: PixelBuffer = {data: new Uint8ClampedArray([1, 2, 3, 255]), width: 1, height: 1};
const ops = createDefaultImageOps("png");

describe("createImageComputeScheduler", () => {
	it("uses wasm when it succeeds", async () => {
		const used: string[] = [];
		const s = createImageComputeScheduler({
			wasmApply: async () => {
				used.push("wasm");
				return {data: new Uint8ClampedArray([9, 0, 0, 255]), width: 1, height: 1};
			},
			workerApply: async () => {
				used.push("worker");
				return src;
			}
		});
		const out = await s.apply(src, ops);
		assert.equal(out.data[0], 9);
		assert.deepEqual(used, ["wasm"]);
	});

	it("falls back to worker once and stays there", async () => {
		const used: string[] = [];
		let toasts = 0;
		const s = createImageComputeScheduler({
			wasmApply: async () => {
				used.push("wasm");
				throw new Error("wasm down");
			},
			workerApply: async () => {
				used.push("worker");
				return {data: new Uint8ClampedArray([7, 0, 0, 255]), width: 1, height: 1};
			},
			onFallback: () => {
				toasts += 1;
			}
		});
		assert.equal((await s.apply(src, ops)).data[0], 7);
		assert.equal((await s.apply(src, ops)).data[0], 7);
		assert.deepEqual(used, ["wasm", "worker", "worker"]);
		assert.equal(toasts, 1);
	});

	it("throws when both backends fail", async () => {
		const s = createImageComputeScheduler({
			wasmApply: async () => {
				throw new Error("w");
			},
			workerApply: async () => {
				throw new Error("k");
			}
		});
		await assert.rejects(() => s.apply(src, ops), /k/);
	});

	it("throws image compute unavailable when worker is missing", async () => {
		const wasmFails = createImageComputeScheduler({
			wasmApply: async () => {
				throw new Error("wasm down");
			}
		});
		await assert.rejects(() => wasmFails.apply(src, ops), /image compute unavailable/);

		const noBackends = createImageComputeScheduler({});
		await assert.rejects(() => noBackends.apply(src, ops), /image compute unavailable/);
	});
});
