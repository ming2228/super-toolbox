import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {openShareInner, sealShareInner, assertShareKey} from "../src/utils/dataShareEnvelope.ts";

describe("dataShareEnvelope", () => {
	it("round-trips inner payload with the share key", () => {
		const inner = {exportedAt: "t", categories: ["json"], jsonEdit: [{id: "1", name: "a", jsonText: "{}"}]};
		const env = sealShareInner(inner, "share-secret");
		assert.equal(env.format, "node-tools-share");
		assert.equal(env.innerVersion, 1);
		assert.notEqual(env.ciphertext, JSON.stringify(inner));
		const opened = openShareInner(env, "share-secret") as typeof inner;
		assert.deepEqual(opened, inner);
	});

	it("rejects a wrong share key", () => {
		const env = sealShareInner({x: 1}, "share-secret");
		assert.throws(() => openShareInner(env, "wrong-secret"), /分享密钥不正确|密钥不正确|失败|auth/i);
	});

	it("assertShareKey enforces length and confirm", () => {
		assert.throws(() => assertShareKey("12345"), /6/);
		assert.throws(() => assertShareKey("123456", "123457"), /不一致/);
		assertShareKey("123456", "123456");
	});
});
