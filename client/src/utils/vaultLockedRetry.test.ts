import {describe, it, beforeEach} from "node:test";
import assert from "node:assert/strict";
import {notifyVaultStatusChanged} from "./vaultStatusSync.ts";
import {
	retryAfterVaultUnlock,
	resolveVaultUnlockWaiters,
	shouldSkipVaultLockedRetry
} from "./vaultLockedRetry.ts";

function locked<T>(message = "请先解锁密钥"): {
	success: false;
	code: number;
	message: string;
	vaultLocked: true;
	result: T | null;
} {
	return {success: false, code: 403, message, vaultLocked: true, result: null};
}

function ok<T>(result: T): {success: true; code: number; message: string; result: T} {
	return {success: true, code: 200, message: "success", result};
}

describe("shouldSkipVaultLockedRetry", () => {
	it("skips vault endpoints so unlock itself cannot deadlock", () => {
		assert.equal(shouldSkipVaultLockedRetry("/vault/status"), true);
		assert.equal(shouldSkipVaultLockedRetry("/vault/unlock"), true);
		assert.equal(shouldSkipVaultLockedRetry("http://127.0.0.1:3000/vault/set-key"), true);
		assert.equal(shouldSkipVaultLockedRetry("/httpClient/collections"), false);
		assert.equal(shouldSkipVaultLockedRetry("/redis/connections"), false);
	});

	it("skips localFiles inbox endpoints", () => {
		assert.equal(shouldSkipVaultLockedRetry("/localFiles/inbox/status"), true);
		assert.equal(shouldSkipVaultLockedRetry("/localFiles/inbox/login"), true);
		assert.equal(shouldSkipVaultLockedRetry("/localFiles/inbox/upload"), true);
		assert.equal(shouldSkipVaultLockedRetry("/localFiles/inbox/heartbeat"), true);
		assert.equal(shouldSkipVaultLockedRetry("http://127.0.0.1:3000/localFiles/inbox/list"), true);
		assert.equal(shouldSkipVaultLockedRetry("/localFiles/projects"), false);
	});

	it("keeps passive SQL hover from opening the vault unlock dialog", () => {
		assert.equal(shouldSkipVaultLockedRetry("http://127.0.0.1:3000/databaseManager/connections/123/query/hover"), true);
		assert.equal(shouldSkipVaultLockedRetry("/databaseManager/connections/123/query/progress/abc?session=xyz"), true);
		assert.equal(shouldSkipVaultLockedRetry("/databaseManager/query/diagnostics"), true);
		assert.equal(shouldSkipVaultLockedRetry("/databaseManager/connections/123/query"), false);
	});
});

describe("retryAfterVaultUnlock", () => {
	beforeEach(() => {
		resolveVaultUnlockWaiters(false);
	});

	it("returns success without waiting", async () => {
		const result = ok({id: "1"});
		const out = await retryAfterVaultUnlock(result, async () => ok({id: "retry"}), () => {
			throw new Error("should not open unlock");
		});
		assert.equal(out.success, true);
		if (out.success) assert.equal(out.result.id, "1");
	});

	it("returns locked result when there is no unlock handler", async () => {
		const result = locked();
		const out = await retryAfterVaultUnlock(result, async () => ok("x"), null);
		assert.equal(out.success, false);
		assert.equal(out.vaultLocked, true);
	});

	it("retries the original request after unlock", async () => {
		let opened = 0;
		let retried = 0;
		const pending = retryAfterVaultUnlock(locked(), async () => {
			retried += 1;
			return ok("loaded");
		}, () => {
			opened += 1;
		});
		assert.equal(opened, 1);
		notifyVaultStatusChanged();
		const out = await pending;
		assert.equal(retried, 1);
		assert.equal(out.success, true);
		if (out.success) assert.equal(out.result, "loaded");
	});

	it("returns the original locked result when unlock is cancelled", async () => {
		const original = locked();
		const pending = retryAfterVaultUnlock(original, async () => ok("loaded"), () => {});
		resolveVaultUnlockWaiters(false);
		const out = await pending;
		assert.equal(out, original);
	});

	it("does not wait again if the retry is still locked", async () => {
		let retries = 0;
		const pending = retryAfterVaultUnlock(locked("first"), async () => {
			retries += 1;
			return locked("second");
		}, () => {});
		notifyVaultStatusChanged();
		const out = await pending;
		assert.equal(retries, 1);
		assert.equal(out.success, false);
		assert.equal(out.message, "second");
	});
});
