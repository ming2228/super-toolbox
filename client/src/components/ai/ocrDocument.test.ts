import {test} from "node:test";
import assert from "node:assert/strict";
import {asMarkdown, sealData, tidy} from "./ocrDocument.ts";

test("format document structure without losing original content", () => {
	assert.equal(asMarkdown("Project Report\n\n• Apples\n• Pears"), "# Project Report\n\n- Apples\n- Pears");
	assert.equal(asMarkdown("第一句话。\n\n第二段"), "第一句话。\n\n第二段");
	assert.equal(asMarkdown("\\[x^2+y^2=z^2\\]"), "$$\nx^2+y^2=z^2\n$$");
	assert.equal(asMarkdown("<fcel>Item<fcel>Price<nl><fcel>Apple<fcel>3.00<nl>"), "| Item | Price |\n| --- | --- |\n| Apple | 3.00 |");
	assert.equal(tidy("  A B \r\n\n\n C  "), "A B\n\nC");
});

test("seal matching preserves leading zeros and omits ambiguous fields", () => {
	const raw = "测试科技有限公司\n合同专用章\n00123456789";
	assert.deepEqual(sealData(raw), {文字: raw, 单位: "测试科技有限公司", 印章类型: "合同专用章", 编号: "00123456789"});
	assert.equal(sealData(raw + "\n测试银行").单位, undefined);
	assert.equal(sealData("无匹配").印章类型, undefined);
});
