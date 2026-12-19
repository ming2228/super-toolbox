import assert from "node:assert/strict";
import {test} from "node:test";
import {LogAnalyzer, isLogFile} from "./logAnalyzer.ts";

test("holds 500 lines per page and reads a CRLF and UTF-8 boundary with exact line numbers", async () => {
	const longLine = "a".repeat(1024 * 1024 - 2) + "中";
	const file = new Blob([longLine + "\r\n" + "行\n".repeat(498) + "边界\r\n尾行\r\n"]);
	const analyzer = new LogAnalyzer([file, new Blob()]);
	const first = await analyzer.page(0, 1);
	assert.equal(first.totalPages, 2);
	assert.equal(first.totalLines, 501);
	assert.equal(first.lines.length, 500);
	assert.equal(first.lines[0].text, longLine);
	assert.deepEqual(first.lines[499], {number: 500, text: "边界"});
	assert.deepEqual((await analyzer.page(0, 2)).lines, [{number: 501, text: "尾行"}]);
	assert.deepEqual(await analyzer.page(1, 1), {page: 1, totalPages: 0, totalLines: 0, lines: []});
});

test("preserves blank lines and recognizes supported extensions case-insensitively", async () => {
	const analyzer = new LogAnalyzer([new Blob(["\uFEFF首行\n\n末行"])]);
	assert.deepEqual((await analyzer.page(0, 1)).lines.map(line => line.text), ["首行", "", "末行"]);
	assert.equal(isLogFile("nested/trace.LOG"), true);
	assert.equal(isLogFile("note.tXt"), true);
	assert.equal(isLogFile("trace.log.gz"), false);
});

test("time lookup ranks rows by distance even in an unsorted log", async () => {
	const analyzer = new LogAnalyzer([new Blob([
		"2026-11-23T12:02:00.100 near\n" + "\n".repeat(499),
		"prefix 2026/11/23 12:00:21,123 hit\n2026-11-23 12:00:22\n" + "\n".repeat(498),
		"2026-11-22 23:59:59.999 previous\n",
	])]);
	const minute = await analyzer.locate([0], "2026-11-23 12:00");
	assert.deepEqual(minute.map(({page, number}) => [page, number]), [[2, 501], [2, 502], [1, 1]]);
	assert.equal(minute[0].timestamp, "2026/11/23 12:00:21,123");
	assert.deepEqual((await analyzer.locate([0], "2026/11/23 12:00")).map(item => item.page), [2, 2, 1]);
	await assert.rejects(analyzer.locate([0], "2026-02-30"), /时间/);
});

test("a date-only lookup covers the whole day even with a cleared or zero-minute range", async () => {
	const analyzer = new LogAnalyzer([new Blob([
		"2026-11-22 23:59:59.999 previous day\n",
		"\n".repeat(499),
		"2026-11-23 23:59:59.999 requested day\n",
		"\n".repeat(499),
		"2026-11-24 00:00:00 next day\n",
	])]);
	for (const date of ["2026/11/23", "2026-11-23"]) {
		for (const minutes of [null, 0, 5, -1]) {
			assert.deepEqual((await analyzer.locate([0], date, minutes)).map(item => item.number), [501]);
		}
	}
	await assert.rejects(analyzer.locate([0], "2026-11-23 12:00", null), /时间范围/);
});

test("the default five-minute window includes both endpoints and excludes timestamps just beyond them", async () => {
	const analyzer = new LogAnalyzer([new Blob([
		"2026-11-24 09:54:59.999\n",
		"2026-11-24 09:55:00.000\n",
		"2026-11-24 10:05:00.001\n",
		"2026-11-24 10:05:00.000\n",
		"2026-11-24 10:00:00.200\n",
		"2026-11-24 09:59:59.900\n",
	])]);
	assert.deepEqual((await analyzer.locate([0], "2026-11-24 10:00")).map(item => [item.number, item.distance]), [
		[6, 100], [5, 200], [2, 300_000], [4, 300_000],
	]);
});

test("a custom window crosses midnight and returns the closest ten distinct lines", async () => {
	const analyzer = new LogAnalyzer([new Blob([
		"2026-11-23 23:57:59.999\n",
		"2026-11-23 23:58:00\n",
		...Array.from({length: 12}, (_, i) => `2026-11-24 00:00:${String(12 - i).padStart(2, "0")}\n`),
	])]);
	const closest = await analyzer.locate([0], "2026/11/24 00:00", 2);
	assert.deepEqual(closest.map(item => item.distance), [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10_000]);
	assert.ok(closest.every(item => item.page === 1));
	assert.deepEqual(await analyzer.locate([0], "2026/11/24 00:00", 0), []);
	assert.deepEqual((await analyzer.locate([0], "2026/11/23 23:59", 1)).map(item => item.number), [2]);
	await assert.rejects(analyzer.locate([0], "2026/11/24 00:00", -1), /时间范围/);
});

test("time lookup orders candidates across files with the source path index for each page", async () => {
	const analyzer = new LogAnalyzer([
		new Blob(["2026-11-23 12:02:00\n"]),
		new Blob(),
		new Blob(["filler\n".repeat(500) + "2026/11/23 12:00:21.123 hit\n"]),
		new Blob(["2026-11-23 12:00:05 excluded\n"]),
	]);
	const progress: number[] = [];
	const result = await analyzer.locate([0, 1, 2], "2026-11-23 12:00", 2, percent => progress.push(percent));
	assert.deepEqual(result.map(({fileId, page, number}) => [fileId, page, number]), [[2, 2, 501], [0, 1, 1]]);
	assert.equal(progress.at(-1), 100);
	assert.ok(progress.every((percent, i) => i === 0 || percent > progress[i - 1]));
});

test("equally close pages include other files before another page from the same file", async () => {
	const analyzer = new LogAnalyzer([
		new Blob([("2026-11-23 first\n" + "\n".repeat(499)).repeat(12)]),
		new Blob(["2026-11-23 second\n"]),
	]);
	const result = await analyzer.locate([0, 1], "2026-11-23");
	assert.equal(result.length, 10);
	assert.deepEqual(result.slice(0, 3).map(({fileId, page}) => [fileId, page]), [[0, 1], [1, 1], [0, 2]]);
});

test("the first preview block is readable while the rest of the file is still indexing", async () => {
	const tail = Promise.withResolvers<void>();
	class PausedBlob extends Blob {
		override slice(start?: number, end?: number, contentType?: string): Blob {
			const chunk = super.slice(start, end, contentType);
			if ((start ?? 0) >= 1024 * 1024) {
				const read = chunk.arrayBuffer.bind(chunk);
				chunk.arrayBuffer = async () => { await tail.promise; return read(); };
			}
			return chunk;
		}
	}
	const analyzer = new LogAnalyzer([new PausedBlob(["短行\r\n".repeat(500) + "a".repeat(1024 * 1024) + "\n"])]);
	const total = analyzer.previewTotal(0);
	try {
		const first = await Promise.race([
			analyzer.previewBlock(0, 1),
			new Promise<never>((_, reject) => {
				setTimeout(() => reject(new Error("首块仍在等待完整索引")), 1000).unref();
			}),
		]);
		assert.equal(first.lines.length, 500);
		assert.deepEqual(first.lines[499], {number: 500, text: "短行"});
	} finally {
		tail.resolve();
	}
	assert.equal(await total, 501);
});

test("the head displays short rows even when an enormous later row has no checkpoint yet", async () => {
	const prefix = "短行\n".repeat(40);
	const analyzer = new LogAnalyzer([new Blob([prefix, "a".repeat(2 * 1024 * 1024)])]);
	const head = await analyzer.previewHead(0);
	assert.deepEqual(head.lines[39], {number: 40, text: "短行"});
	assert.equal(head.lines[40].text.length, 8192);
});

test("preview splits very long rows at UTF-8 boundaries and preserves the global row number", async () => {
	const prefix = "a".repeat(8 * 1024 - 1);
	const file = new Blob(["header\n", prefix, "中😀后续\r\n", "last"]);
	const analyzer = new LogAnalyzer([file]);
	const preview = await analyzer.previewBlock(0, 1);
	assert.equal(await analyzer.previewTotal(0), 3);
	assert.equal(preview.lines[1].number, 2);
	assert.equal(preview.lines[1].text, prefix + "中");
	assert.deepEqual(preview.lines[1].segment, {index: 0, count: 2});
	assert.equal((await analyzer.previewSegment(0, 2, 1)).text, "😀后续");
	assert.deepEqual(preview.lines[2], {number: 3, text: "last"});
});

test("whole-row matches are projected onto both displayed segments", async () => {
	const prefix = "a".repeat(8191);
	const analyzer = new LogAnalyzer([new Blob([prefix + "abc tail\n", prefix + "😀\r\n"])]);
	const literal = {text: "abc", regex: false, caseSensitive: true};
	const first = await analyzer.previewBlock(0, 1, literal);
	assert.deepEqual(first.lines[0].ranges, [[8191, 8192]]);
	assert.deepEqual((await analyzer.previewSegment(0, 1, 1, literal)).ranges, [[0, 2]]);
	assert.equal(first.lines[1].segment?.count, 1);
});

test("parallel time lookup handles a page split by long rows and preserves date-only deduplication", async () => {
	const files = [
		new Blob(["2026-11-23 10:04\n", "中".repeat(400_000), " 2026-11-23 10:00\n",
			"2026-11-23 10:02\n", "\n".repeat(497), "2026-11-23 10:01"]),
		new Blob(["2026-11-23 10:01"]),
	];
	const helper = new LogAnalyzer(files);
	const starts: number[] = [];
	const owner = new LogAnalyzer(files, undefined, {
		width: 2,
		run(task) {
			starts.push(task.firstLine);
			return helper.scanChunk(task);
		},
	});
	const date = await owner.locate([0, 1], "2026-11-23", null);
	assert.deepEqual(starts, [1, 2, 3]);
	assert.deepEqual(date.map(hit => [hit.fileId, hit.number]), [[0, 1], [1, 1], [0, 501]]);
	const timed = await owner.locate([0, 1], "2026-11-23 10:00");
	assert.deepEqual(timed.map(hit => [hit.fileId, hit.number]), [[0, 2], [1, 1], [0, 501], [0, 3], [0, 1]]);
});
