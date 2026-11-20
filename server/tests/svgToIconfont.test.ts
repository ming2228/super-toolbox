import {it} from "node:test";
import assert from "node:assert/strict";
import opentype from "opentype.js";
import {buildIconfontFromUploads} from "../src/utils/svgToIconfont.js";

it("builds usable font resources from an uploaded SVG with the installed stream API", async () => {
	const result = await buildIconfontFromUploads([
		{filename: "square.svg", buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2H22V22H2Z"/></svg>')}
	], {fontName: "typecheck-font", prefix: "check", startUnicode: 0xe700});
	assert.deepEqual(result.codepoints, {square: "e700"});
	const ttf = result.files["typecheck-font.ttf"];
	const font = opentype.parse(new Uint8Array(ttf).buffer);
	assert.notEqual(font.charToGlyphIndex(String.fromCodePoint(0xe700)), 0);
	assert.equal(result.files["typecheck-font.woff"].subarray(0, 4).toString("ascii"), "wOFF");
	if (result.files["typecheck-font.woff2"]) {
		assert.equal(result.files["typecheck-font.woff2"].subarray(0, 4).toString("ascii"), "wOF2");
	}
	assert.match(result.css, /typecheck-font/);
	assert.match(result.html, /square/);
});
