import {describe, it} from "node:test";
import assert from "node:assert/strict";
import hljs from "highlight.js/lib/core";
import kotlin from "highlight.js/lib/languages/kotlin";
import type {SideBySideRow} from "./gitLogModel.ts";
import {
	assembleSide,
	globKeyMatchesLanguage,
	languageIdForExtension,
	languageIdFromGlobKey,
	linesFromHighlightHtml,
	pathExtension
} from "./diffHighlight.ts";

hljs.registerLanguage("kotlin", kotlin);

const known = new Set(["kotlin", "java", "python", "json"]);

function row(hunkId: number, left: string | null, right: string | null): SideBySideRow {
	return {
		hunkId,
		changeId: null,
		left: left === null ? null : {lineNo: 1, text: left},
		right: right === null ? null : {lineNo: 1, text: right}
	};
}

describe("diffHighlight", () => {
	it("reads a language id from a Vite glob key", () => {
		assert.equal(languageIdFromGlobKey("../../../node_modules/highlight.js/lib/languages/kotlin.js"), "kotlin");
		assert.equal(languageIdFromGlobKey("../../../node_modules/highlight.js/lib/languages/kotlin.js?v=fab47be4"), "kotlin");
		assert.equal(languageIdFromGlobKey("../../../node_modules/highlight.js/lib/languages/kotlin.ts?v=fab47be4"), null);
	});

	it("matches a language file when Vite adds a query string", () => {
		assert.equal(globKeyMatchesLanguage("../../../node_modules/highlight.js/lib/languages/kotlin.js?v=abc", "kotlin"), true);
		assert.equal(globKeyMatchesLanguage("../../../node_modules/highlight.js/lib/languages/kotlin.js", "kotlin"), true);
		assert.equal(globKeyMatchesLanguage("../../../node_modules/highlight.js/lib/languages/javascript.js?v=abc", "kotlin"), false);
	});

	it("maps extensions to highlight.js language ids", () => {
		assert.equal(pathExtension("dir/File.gradle.kts"), "kts");
		assert.equal(languageIdForExtension("kt", known), "kotlin");
		assert.equal(languageIdForExtension("kts", known), "kotlin");
		assert.equal(languageIdForExtension("java", known), "java");
		assert.equal(languageIdForExtension("python", known), "python");
		assert.equal(languageIdForExtension("nope", known), null);
	});

	it("keeps a keyword class and the original line count", () => {
		const html = hljs.highlight("fun main() {\n}", {language: "kotlin", ignoreIllegals: true}).value;
		const lines = linesFromHighlightHtml(html, 2);
		assert.ok(lines);
		assert.equal(lines.length, 2);
		assert.equal(lines[0].some((token) => token.className === "hljs-keyword" && token.text === "fun"), true);
	});

	it("returns null when the highlighted line count does not match", () => {
		assert.equal(linesFromHighlightHtml("a\nb", 3), null);
	});

	it("decodes escaped source text", () => {
		const lines = linesFromHighlightHtml('<span class="hljs-string">&lt;tag&gt;</span>', 1);
		assert.ok(lines);
		assert.equal(lines[0][0].text, "<tag>");
	});

	it("drops the whole side when one hunk fails", () => {
		const rows = [row(0, "fun", "fun"), row(1, "val", "val")];
		const failed = assembleSide(rows, "left", () => null);
		assert.equal(failed, null);
		const ok = assembleSide(rows, "left", (source) => [[{className: "hljs-keyword", text: source}]]);
		assert.equal(ok?.[0]?.[0].text, "fun");
		assert.equal(ok?.[1]?.[0].text, "val");
		assert.equal(ok?.[0]?.[0].className, "hljs-keyword");
	});
});
