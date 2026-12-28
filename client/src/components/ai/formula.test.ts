import {test} from "node:test";
import assert from "node:assert/strict";
import {renderFormula} from "./formula.ts";

test("formula renders inline, display and fenced OCR as independent SVG", () => {
	const source = String.raw`x=\frac{-b\pm\sqrt{b^2-4ac}}{2a}`;
	const {svg, width, height} = renderFormula(source);
	assert.ok(width > height && height > 0);
	assert.match(svg, /data-mml-node="mfrac"/);
	assert.match(svg, /data-mml-node="msqrt"/);
	assert.match(svg, /<path /);
	assert.doesNotMatch(svg, /href=|<use/);
	for (const [start, end] of [["$$","$$"], ["$","$"], ["\\[","\\]"], ["\\(","\\)"], ["```latex\n","\n```"]]) {
		assert.equal(renderFormula(start + source + end).svg, svg);
	}
});

test("invalid formula cannot load packages or links and editing can recover", () => {
	for (const bad of ["", "x".repeat(8193), "\\frac{2}", "\\href{https://example.org}{A}", "\\require{html}"]) {
		assert.throws(() => renderFormula(bad));
	}
	assert.match(renderFormula("\\begin{pmatrix}a & b \\\\ c & d\\end{pmatrix}").svg, /mtable/);
});
