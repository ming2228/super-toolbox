import assert from "node:assert/strict";
import {test} from "node:test";
import {saveBody, uploadPages} from "./jsonTransfer.ts";

test("incremental JSON saves preserve UTF-16 boundaries, whitespace and exact large integers", () => {
	const textVersion = "server-provided";
	for (const len of [1024, 4095, 4096, 8191, 1000000]) {
		const left = " ".repeat(len), right = ' 9007199254740993 \r\n' + " ".repeat(len);
		for (const [old, next] of [["😃", "😄"], ["😃", "🈃"], ["", "😃"], ["😄", ""], ["abc", "中文"]]) {
			const content = left + old + right;
			const edited = left + next + right;
			const body = saveBody(edited, {content, textVersion});
			assert.equal(body.textVersion, textVersion);
			assert.ok(body.change);
			const {from, to, text} = body.change;
			assert.equal(content.slice(0, from) + text + content.slice(to), edited);
			assert.equal(Buffer.from(text).toString(), text);
			assert.ok(JSON.stringify(body).length < 160);
		}
	}
});

test("never patch an unknown or pretty-printed baseline", () => {
	const content = " ".repeat(4096);
	assert.equal(saveBody(content, {content}).json_text, content);
	assert.equal(saveBody(content, {content, formatted:true, textVersion:"old"}).json_text, content);
	assert.equal(saveBody("1".repeat(4096), {content, textVersion:"old"}).json_text, "1".repeat(4096));
});

test("parallel uploads drain all in-flight writes before cleanup and stop scheduling", async () => {
	for (const mode of ["cancel", "failure", "done"]) {
		const controller = new AbortController();
		const progress: number[] = [], sent: number[] = [];
		let pending = 0, peak = 0;
		const work = uploadPages(12, 3, controller.signal, async i => {
			peak = Math.max(peak, ++pending);
			sent.push(i);
			await new Promise(resolve => setTimeout(resolve, i ? 8 : 1));
			pending--;
			if (!i && mode === "cancel") controller.abort(new Error("cancel"));
			if (!i && mode === "failure") throw new Error("failure");
		}, done => progress.push(done));
		if (mode === "done") {
			await work;
			assert.deepEqual(progress, Array.from({length:12}, (_, i) => i + 1));
		} else {
			await assert.rejects(work, new RegExp(mode));
			assert.deepEqual(sent, [0,1,2]);
			assert.deepEqual(progress, []);
		}
		assert.equal(peak, 3);
		assert.equal(pending, 0);
	}
});
