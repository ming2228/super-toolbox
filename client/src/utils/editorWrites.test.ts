import {it} from "node:test";
import assert from "node:assert/strict";
import {EditorWrites} from "./editorWrites.ts";

it("a failed save cannot block newer drafts or unrelated documents", async () => {
	const queue = new EditorWrites();
	const order:string[] = [];
	const gate = Promise.withResolvers<void>();
	const previous = queue.run("a", async () => {
		await gate.promise;
		order.push("first");
		throw Error("offline");
	});
	const next = queue.run("a", async () => {order.push("second");});
	await queue.run("b", async () => {order.push("other");});
	assert.deepEqual(order, ["other"]);
	gate.resolve();
	await assert.rejects(previous, /offline/);
	await next;
	assert.deepEqual(order, ["other", "first", "second"]);
});
