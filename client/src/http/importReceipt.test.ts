import test from "node:test";
import assert from "node:assert/strict";
import {ImportReceipt, commitSource} from "./importReceipt.ts";

test("cancel, supersede and consume release exactly the right import", () => {
	const dropped: string[] = [];
	const receipt = new ImportReceipt(async key => dropped.push(key));
	const first = receipt.begin();
	const second = receipt.begin();
	assert.equal(first("late"), false);
	assert.equal(second("current"), true);
	receipt.cancel();
	receipt.cancel();
	assert.deepEqual(dropped, ["late", "current"]);
	receipt.begin()("once");
	assert.deepEqual(commitSource(receipt.consume(), {base64:"huge"}), {importReceipt:"once"});
	receipt.cancel();
	assert.deepEqual(dropped, ["late", "current"]);
	assert.equal(receipt.consume(), undefined);
});

test("legacy or constrained services retain the old commit body", () => {
	const receipt = new ImportReceipt(async () => {});
	receipt.begin()();
	const source = {envelope:{ciphertext:"share"}};
	assert.deepEqual(commitSource(receipt.consume(), source), source);
});
