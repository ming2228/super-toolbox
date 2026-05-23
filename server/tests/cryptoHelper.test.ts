import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {decryptText, deriveKey, encryptText} from "../src/utils/cryptoHelper.js";

describe("cryptoHelper", () => {
	it("encrypts and decrypts round-trip", () => {
		process.env.CONFIG_ENCRYPTION_KEY = "test-env-key-at-least-32-characters-long";
		const plain = "my-redis-password";
		const enc = encryptText(plain, "");
		assert.notEqual(enc, plain);
		assert.equal(decryptText(enc, ""), plain);
	});

	it("different master password produces different ciphertext", () => {
		process.env.CONFIG_ENCRYPTION_KEY = "test-env-key-at-least-32-characters-long";
		const plain = "secret";
		const a = encryptText(plain, "master1");
		const b = encryptText(plain, "master2");
		assert.notEqual(a, b);
	});

	it("deriveKey is deterministic for same inputs", () => {
		process.env.CONFIG_ENCRYPTION_KEY = "env-key-32-chars-minimum-length!!";
		const k1 = deriveKey("salt123", "pwd");
		const k2 = deriveKey("salt123", "pwd");
		assert.equal(k1.toString("hex"), k2.toString("hex"));
	});
});
