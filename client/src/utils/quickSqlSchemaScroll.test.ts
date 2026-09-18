import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../App.css"), "utf8");

function blockFor(selector: string): string {
	const idx = css.indexOf(selector);
	assert.notEqual(idx, -1, `missing selector ${selector}`);
	const open = css.indexOf("{", idx);
	const close = css.indexOf("}", open);
	return css.slice(open, close + 1);
}

describe("quick-sql schema tabs inner scroll (antd 6)", () => {
	it("constrains the antd 6 tab body holder so panes can scroll inside the schema panel", () => {
		const holder = blockFor(
			".quick-sql-schema-tabs .ant-tabs-body-holder,\n.quick-sql-schema-tabs .ant-tabs-body,\n.quick-sql-schema-tabs .ant-tabs-content-holder"
		);
		assert.match(holder, /min-height:\s*0/);
		assert.match(holder, /overflow:\s*hidden/);
		assert.match(holder, /display:\s*flex/);
	});

	it("makes the active pane a flex column so form list and DDL fill remaining height", () => {
		const pane = blockFor(
			".quick-sql-schema-tabs .ant-tabs-content:not(.ant-tabs-content-hidden),\n.quick-sql-schema-tabs .ant-tabs-tabpane-active"
		);
		assert.match(pane, /min-height:\s*0/);
		assert.match(pane, /display:\s*flex/);
		assert.match(pane, /flex-direction:\s*column/);
		assert.match(pane, /overflow:\s*hidden/);
	});

	it("does not paint a sticky search overlay on the form toolbar", () => {
		const toolbar = blockFor(".quick-sql-schema-form-toolbar");
		assert.doesNotMatch(toolbar, /position:\s*sticky/);
		assert.doesNotMatch(toolbar, /background:/);
	});

	it("scrolls the form collapse list inside remaining height", () => {
		const list = blockFor(".quick-sql-schema-form-list");
		assert.match(list, /flex:\s*1/);
		assert.match(list, /min-height:\s*0/);
		assert.match(list, /overflow:\s*auto/);
	});
});
