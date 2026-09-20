import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {vaultDecrypt, vaultEncrypt} from "../src/utils/vaultCrypto.js";

describe("vaultCrypto", () => {
	it("round-trips plaintext", () => {
		const enc = vaultEncrypt("hello-secret", "user-pass-1");
		assert.notEqual(enc, "hello-secret");
		assert.equal(vaultDecrypt(enc, "user-pass-1"), "hello-secret");
	});

	it("fails decrypt with wrong key", () => {
		const enc = vaultEncrypt("hello-secret", "user-pass-1");
		assert.throws(() => vaultDecrypt(enc, "wrong"), /失败|fail|unable|auth|bad/i);
	});

	it("decrypts many times with the same key without repeating scrypt", () => {
		const enc = vaultEncrypt("hello-secret", "user-pass-1");
		vaultDecrypt(enc, "user-pass-1");
		const t0 = Date.now();
		for (let i = 0; i < 40; i++) vaultDecrypt(enc, "user-pass-1");
		const elapsed = Date.now() - t0;
		assert.ok(elapsed < 200, `40 decrypts took ${elapsed}ms`);
	});
});
