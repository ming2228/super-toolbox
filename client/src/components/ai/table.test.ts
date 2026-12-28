import {test} from "node:test";
import assert from "node:assert/strict";
import {BlobReader, TextWriter, ZipReader} from "@zip.js/zip.js";
import {textWorkbook} from "../httpClient/LoopExport.ts";
import {chartSeries, csvText, parseGrid, parseTable, spreadsheetText} from "./table.ts";

test("chart OCR pipe data and OTSL table retain exact model values", () => {
	const rows = parseTable("Month | Sales\nJan | 50\nFeb | 75\nMar | 25");
	const [sales] = chartSeries(rows, false);
	assert.equal(sales.title, "Sales");
	assert.ok(sales.valid);
	assert.deepEqual(sales.points.map(p => [p.label, p.value]), [["Jan",50],["Feb",75],["Mar",25]]);
	const prices = parseTable("<fcel>Item<fcel>Price<nl><fcel>Apple<fcel>3.00<nl><fcel>Orange<fcel>5.00<nl>");
	assert.equal(spreadsheetText(prices), "Item\tPrice\r\nApple\t3.00\r\nOrange\t5.00");
	assert.equal(spreadsheetText([["=1+1","x\n=1+1"]]), "'=1+1\tx =1+1");
});

test("charts support transposition and reject missing or inconsistent units", () => {
	const rows = parseTable("| Month | Jan | Feb |\n| --- | --- | --- |\n| Sales | 3,500 | 2,000 |");
	assert.deepEqual(chartSeries(rows, true)[0].points.map(p => p.value), [3500,2000]);
	assert.equal(chartSeries([["A","5%"],["B","6"]], false)[0].valid, false);
	assert.equal(chartSeries([["Month","Sales"],["A",""]], false)[0].valid, false);
	assert.deepEqual(parseTable("A | B\nC | D | E"), []);
});

test("merged cells preserve anchor span without hiding adjacent data", () => {
	for (const text of ["<table><fcel>A<lcel><ecel><nl><ucel><xcel><fcel>B",
		"<tr><td colspan=2 rowspan=2>A</td><td></td></tr><tr><td>B</td></tr>"]) {
		const {spans} = parseGrid(text);
		assert.deepEqual(spans.get("0,0"), {rowSpan:2,colSpan:2});
		assert.equal(spans.get("1,1"), null);
		assert.equal(spans.get("1,2"), undefined);
	}
	assert.equal(parseGrid("<fcel>A<lcel><nl><ucel><fcel>B").spans.size, 0);
});

test("recognizes Paddle table cells, merge placeholders and literal numbers", () => {
	const sample = "<fcel>Item<fcel>Count<fcel>Price<nl><fcel>Apple<fcel>15<fcel>3.00<nl><fcel>Pear<fcel>8<fcel>1.25<nl>";
	assert.deepEqual(parseTable(sample), [["Item","Count","Price"],["Apple","15","3.00"],["Pear","8","1.25"]]);
	assert.deepEqual(parseTable("<fcel>A<lcel><ecel><nl><ucel><xcel><fcel>B"), [["A","",""],["","","B"]]);
	assert.deepEqual(parseTable("invalid"), []);
});

test("expands bounded HTML spans and treats decoded tags as text", () => {
	assert.deepEqual(parseTable('<tr><th rowspan="2">A</th><td colspan="2">B</td></tr><tr><td>1<br>2</td><td>&lt;img&gt;</td></tr>'),
		[["A","B",""],["","1\n2","<img>"]]);
	assert.deepEqual(parseTable("<tr><td rowspan=999999>test</td></tr>"), []);
});

test("CSV escapes quotes, line breaks and formula prefixes while XLSX retains literal text", async () => {
	const rows = [['"a,b"\n', "=1+1", "  @test", "001", "<f>"]];
	assert.equal(csvText(rows), "\ufeff\"\"\"a,b\"\"\n\",\"'=1+1\",\"'  @test\",\"001\",\"<f>\"");
	const reader = new ZipReader(new BlobReader(await textWorkbook(rows)), {useWebWorkers:false});
	try {
		const entry = (await reader.getEntries()).find(e => e.filename === "xl/worksheets/sheet1.xml")!;
		const xml = await entry.getData!(new TextWriter(), {checkSignature:true});
		assert.match(xml, /t="inlineStr".*>=1\+1<.*>001<.*&lt;f&gt;/s);
		assert.doesNotMatch(xml, /<f>/);
	} finally { await reader.close(); }
});
