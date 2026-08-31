import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {notifyVaultStatusChanged, subscribeVaultStatusChanged} from "./vaultStatusSync.ts";

describe("vaultStatusSync", () => {
	it("notifies all subscribers", () => {
		const seen: number[] = [];
		const offA = subscribeVaultStatusChanged(() => {
			seen.push(1);
		});
		const offB = subscribeVaultStatusChanged(() => {
			seen.push(2);
		});
		notifyVaultStatusChanged();
		assert.deepEqual(seen, [1, 2]);
		offA();
		offB();
	});

	it("does not notify after unsubscribe", () => {
		let count = 0;
		const off = subscribeVaultStatusChanged(() => {
			count += 1;
		});
		off();
		notifyVaultStatusChanged();
		assert.equal(count, 0);
	});
});
