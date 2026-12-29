import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {binaryParser, loadParser} from "./runtime.ts";

async function asset(name: string) {
	const bytes = readFileSync(new URL("../../parser/" + name + ".wasm", import.meta.url));
	assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)), []);
	return new Response(bytes);
}

test("image module converts alpha PNG to JPEG and never returns stale output", async t => {
	t.mock.method(globalThis, "fetch", asset);
	const parse = await binaryParser("cos");
	assert.ok(parse);
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAcAAAAFCAYAAACJmvbYAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAE0lEQVQImWP4z8DAgAvjlKChJAAVCSLeVcqMKgAAAABJRU5ErkJggg==", "base64");
	const image = parse(png, {format: "jpeg", matteColor: "#00ff00", jpegQuality: 100});
	assert.deepEqual([...image.subarray(0, 2)], [255, 216]);
	const result = parse(image, {format: "png"});
	assert.deepEqual([...result.subarray(0, 4)], [137, 80, 78, 71]);
	assert.equal(parse(png, {format: "webp"}).length, 0);
	assert.equal(parse(new Uint8Array(), {format: "png"}).length, 0);
	assert.deepEqual([...image.subarray(0, 2)], [255, 216]);
});

test("iconfont preview validates paths and preserves sorted names, codepoints and CSS escapes", async t => {
	t.mock.method(globalThis, "fetch", asset);
	const parse = await loadParser("iconfont");
	assert.ok(parse);
	const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="12" height="12"/></svg>';
	const icons = [["中.svg", svg], ["box.svg", svg]];
	const {result} = parse<{result: {codepoints: Record<string, string>; css: string}}>([{prefix: "i"}, icons])!;
	assert.deepEqual(result.codepoints, {box: "e600", "中": "e601"});
	assert.ok(result.css.includes('.i-box::before { content: "\\e600"; }'));
	for (const input of [[{}, [...icons, ...icons]], [{startUnicode: "d800"}, icons], [{}, [["empty.svg", "<svg/>"]]]]) {
		assert.equal(parse<{success: boolean}>(input)?.success, false);
	}
});

test("Word module rejects broken data and escapes document text", async t => {
	t.mock.method(globalThis, "fetch", asset);
	const parse = await binaryParser("doc");
	assert.ok(parse);
	const read = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(parse(bytes)));
	assert.ok(read(Buffer.from("bad")).error);
	if (process.platform === "darwin") {
		const word = execFileSync("textutil", ["-convert", "doc", "-stdin", "-stdout", "-format", "txt"], {input: "中文 & <Test>\n下一行\n\n下一段"});
		assert.equal(read(word).html, "<p>中文 &amp; &lt;Test&gt;<br/>下一行</p>\n<p>下一段</p>");
	}
});
