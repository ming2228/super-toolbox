import {describe, it, beforeEach} from "node:test";
import assert from "node:assert/strict";
import {
	LAN_RECEIVE_TOKEN_KEY,
	clearLanReceiveToken,
	readLanReceiveToken,
	writeLanReceiveToken
} from "./lanReceiveToken.ts";

const mem = new Map<string, string>();
beforeEach(() => {
	mem.clear();
	(globalThis as unknown as {localStorage: Storage}).localStorage = {
		getItem: (k) => mem.get(k) ?? null,
		setItem: (k, v) => void mem.set(k, v),
		removeItem: (k) => void mem.delete(k),
		clear: () => mem.clear(),
		key: () => null,
		length: 0
	};
});

it("round-trips and clears", () => {
	assert.equal(readLanReceiveToken(), null);
	writeLanReceiveToken({token: "t", expiresAt: 9});
	assert.deepEqual(readLanReceiveToken(), {token: "t", expiresAt: 9});
	assert.equal(mem.get(LAN_RECEIVE_TOKEN_KEY)?.includes("t"), true);
	clearLanReceiveToken();
	assert.equal(readLanReceiveToken(), null);
});
