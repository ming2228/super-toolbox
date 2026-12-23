import {describe, it} from "node:test";
import assert from "node:assert/strict";

describe("httpClientLoadtestSchedule", () => {
	it("ramp 10s to 10 VUs is linear and 0 ramp is immediate", async () => {
		const {intendedVuCount} = await import(
			"../core/utils/httpClientLoadtestSchedule.js"
		);
		assert.equal(intendedVuCount({elapsedMs: 0, rampSeconds: 0, vuTarget: 8}), 8);
		assert.equal(intendedVuCount({elapsedMs: 0, rampSeconds: 10, vuTarget: 10}), 1);
		assert.equal(intendedVuCount({elapsedMs: 5000, rampSeconds: 10, vuTarget: 10}), 5);
		assert.equal(intendedVuCount({elapsedMs: 10000, rampSeconds: 10, vuTarget: 10}), 10);
	});

	it("stops on duration, in-flight+completed cap, user stop, or zero VUs after ramp", async () => {
		const {shouldStop} = await import(
			"../core/utils/httpClientLoadtestSchedule.js"
		);
		assert.equal(
			shouldStop({
				elapsedMs: 30000,
				durationSeconds: 30,
				completed: 0,
				inFlight: 0,
				maxRequests: null,
				stopRequested: false,
				activeVus: 2,
				ramping: false,
			}),
			true,
		);
		assert.equal(
			shouldStop({
				elapsedMs: 1000,
				durationSeconds: 30,
				completed: 8,
				inFlight: 2,
				maxRequests: 10,
				stopRequested: false,
				activeVus: 2,
				ramping: false,
			}),
			true,
		);
		assert.equal(
			shouldStop({
				elapsedMs: 1000,
				durationSeconds: 30,
				completed: 7,
				inFlight: 2,
				maxRequests: 10,
				stopRequested: false,
				activeVus: 2,
				ramping: false,
			}),
			false,
		);
		assert.equal(
			shouldStop({
				elapsedMs: 1000,
				durationSeconds: 30,
				completed: 0,
				inFlight: 0,
				maxRequests: 100,
				stopRequested: true,
				activeVus: 2,
				ramping: false,
			}),
			true,
		);
		assert.equal(
			shouldStop({
				elapsedMs: 1000,
				durationSeconds: 30,
				completed: 0,
				inFlight: 0,
				maxRequests: 100,
				stopRequested: false,
				activeVus: 0,
				ramping: false,
			}),
			true,
		);
		assert.equal(
			shouldStop({
				elapsedMs: 1000,
				durationSeconds: 30,
				completed: 0,
				inFlight: 0,
				maxRequests: 100,
				stopRequested: false,
				activeVus: 0,
				ramping: true,
			}),
			false,
		);
	});

	it("rejects start without steps, stop conditions, vu, or with broken refs", async () => {
		const {validateStart} = await import(
			"../core/utils/httpClientLoadtestSchedule.js"
		);
		assert.equal(
			validateStart({
				stepCount: 0,
				durationSeconds: 30,
				maxRequests: null,
				vuTarget: 1,
				brokenRefs: [],
				blankManualUrls: false,
				alreadyRunning: false,
			}).ok,
			false,
		);
		assert.equal(
			validateStart({
				stepCount: 1,
				durationSeconds: null,
				maxRequests: null,
				vuTarget: 1,
				brokenRefs: [],
				blankManualUrls: false,
				alreadyRunning: false,
			}).ok,
			false,
		);
		assert.equal(
			validateStart({
				stepCount: 1,
				durationSeconds: 30,
				maxRequests: null,
				vuTarget: 1,
				brokenRefs: ["abc"],
				blankManualUrls: false,
				alreadyRunning: false,
			}).statusCode,
			400,
		);
		assert.equal(
			validateStart({
				stepCount: 1,
				durationSeconds: 30,
				maxRequests: null,
				vuTarget: 1,
				brokenRefs: [],
				blankManualUrls: false,
				alreadyRunning: true,
			}).statusCode,
			409,
		);
		assert.equal(
			validateStart({
				stepCount: 1,
				durationSeconds: 30,
				maxRequests: null,
				vuTarget: 1,
				brokenRefs: [],
				blankManualUrls: false,
				alreadyRunning: false,
				hasFileFormItems: true,
			}).message,
			"压测暂不支持文件表单字段",
		);
	});
});
