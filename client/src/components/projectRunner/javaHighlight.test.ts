import assert from "node:assert/strict";
import {test} from "node:test";
import {javaLines} from "./javaHighlight.ts";

test("Java highlighting retains exact line numbers, multiline comments and literal HTML", () => {
	const code = "/*\r\n * example */\r\nString s = \"<span>&\";\r\n";
	const lines = javaLines(code);
	assert.deepEqual(lines.map(line => line.map(token => token.text).join("")), code.split("\r\n"));
	assert.equal(lines[1][0].className, "hljs-comment");
});

test("generated classes keep line offsets when highlighting is bypassed", () => {
	const line = " ".repeat(300001);
	const lines = javaLines(line + "\nreturn 1;");
	assert.equal(lines.length, 2);
	assert.deepEqual(lines[1], [{text: "return 1;", className: null}]);
});
