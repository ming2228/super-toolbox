import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {isVaultLockedMessage, needsVaultUnlock, nextVaultUnlockModalOpen, resolveUnlockOpenAfterExternalChange} from "./vaultLocked.ts";

describe("isVaultLockedMessage", () => {
	it("matches backend unlock/key error text", () => {
		assert.equal(isVaultLockedMessage("请先解锁密钥"), true);
		assert.equal(isVaultLockedMessage("连接失败"), false);
	});
});

describe("needsVaultUnlock", () => {
	it("is true only when a user key is enabled and the vault is locked", () => {
		assert.equal(needsVaultUnlock(null), false);
		assert.equal(needsVaultUnlock({userKeyEnabled: false, unlocked: false}), false);
		assert.equal(needsVaultUnlock({userKeyEnabled: true, unlocked: true}), false);
		assert.equal(needsVaultUnlock({userKeyEnabled: true, unlocked: false}), true);
	});
});

describe("nextVaultUnlockModalOpen", () => {
	it("closes a keep-alive unlock modal after the vault is unlocked elsewhere", () => {
		assert.equal(
			nextVaultUnlockModalOpen(true, {userKeyEnabled: true, unlocked: true}),
			false
		);
	});

	it("keeps the modal open while the vault is still locked", () => {
		assert.equal(
			nextVaultUnlockModalOpen(true, {userKeyEnabled: true, unlocked: false}),
			true
		);
	});

	it("does not reopen a dismissed modal", () => {
		assert.equal(
			nextVaultUnlockModalOpen(false, {userKeyEnabled: true, unlocked: false}),
			false
		);
	});

	it("keeps the modal open when the refreshed status is unknown", () => {
		assert.equal(nextVaultUnlockModalOpen(true, null), true);
	});
});

describe("resolveUnlockOpenAfterExternalChange", () => {
	it("closes retry-style page modals when another surface unlocks", () => {
		assert.equal(
			resolveUnlockOpenAfterExternalChange(true, {kind: "unlocked-elsewhere"}),
			false
		);
	});

	it("uses fetched status for pages that cache vaultStatus", () => {
		assert.equal(
			resolveUnlockOpenAfterExternalChange(true, {
				kind: "fetched",
				status: {userKeyEnabled: true, unlocked: true},
			}),
			false
		);
		assert.equal(
			resolveUnlockOpenAfterExternalChange(true, {
				kind: "fetched",
				status: {userKeyEnabled: true, unlocked: false},
			}),
			true
		);
	});
});
