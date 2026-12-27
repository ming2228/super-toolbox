import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {openAsBlob} from "node:fs";
import {mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {LogAnalyzer} from "./logAnalyzer.ts";
import {logMd5} from "./logMd5.ts";
import {createLogSearchCache, type LogCacheDirectory} from "./logSearchCache.ts";
async function existing(path: string) {
	try {
		return await stat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new DOMException("Missing entry", "NotFoundError");
		throw error;
	}
}

function createTestCacheDirectory(root: string): LogCacheDirectory {
	return {
		async *values() {
			for (const entry of await readdir(root, {withFileTypes: true})) {
				yield {name: entry.name, kind: entry.isDirectory() ? "directory" : "file"};
			}
		},
		async removeEntry(name) {
			await rm(join(root, name), {force: true});
		},
		async getDirectoryHandle(name, options) {
			const path = join(root, name);
			if (options?.create) await mkdir(path, {recursive: true});
			else await existing(path);
			return createTestCacheDirectory(path);
		},
		async getFileHandle(name, options) {
			const path = join(root, name);
			if (!options?.create) await existing(path);
			return {
				getFile: async () => openAsBlob(path),
				async createWritable() {
					let data: Blob | undefined;
					return {
						async write(text) { data = text; },
						async close() {
							if (!data) return;
							const pending = path + ".tmp";
							await writeFile(pending, data.stream());
							await rename(pending, path);
						},
						async abort() { data = undefined; },
					};
				},
			};
		},
	};
}

test("streaming file MD5 agrees with Node across padding and chunk boundaries", async () => {
	for (const size of [0, 55, 56, 63, 64, 65, 1024 * 1024 + 57]) {
		const bytes = Uint8Array.from({length: size}, (_, index) => index % 251);
		assert.equal(await logMd5(new Blob([bytes])), createHash("md5").update(bytes).digest("hex"));
	}
});

test("a cold search reads each byte twice and shares the indexed tail with preview", async t => {
	const path = await mkdtemp(join(tmpdir(), "log-search-reads-"));
	t.after(() => rm(path, {recursive: true, force: true}));
	class CountedBlob extends Blob {
		bytesRead = 0;
		override slice(start?: number, end?: number) {
			const chunk = super.slice(start, end);
			this.bytesRead += chunk.size;
			return chunk;
		}
	}
	const source = "discard\n".repeat(131072) + "match\r\nmatch";
	const file = new CountedBlob([source]);
	const analyzer = new LogAnalyzer([file], createLogSearchCache(createTestCacheDirectory(path)));
	const query = {text: "match", regex: false, caseSensitive: false};
	const result = await analyzer.search([0], query);
	assert.equal(result.total, 2);
	assert.equal(result.files[0].digest, createHash("md5").update(source).digest("hex"));
	assert.equal(await analyzer.previewTotal(0), 131074);
	assert.equal(file.bytesRead, file.size * 2);
	assert.equal((await analyzer.search([0], query)).cachedFiles, 1);
	assert.equal(file.bytesRead, file.size * 2);
});

test("clear removes only MD5 search JSON files and the next search rebuilds them", async (t) => {
	const path = await mkdtemp(join(tmpdir(), "log-search-cache-clear-"));
	t.after(() => rm(path, {recursive: true, force: true}));
	const cache = createLogSearchCache(createTestCacheDirectory(path));
	const source = join(path, "sample.log");
	await writeFile(source, "match\n");
	assert.equal(await cache.clear(), 0);
	assert.deepEqual(await readdir(path), ["sample.log"]);

	const log = await openAsBlob(source);
	const analyzer = new LogAnalyzer([log], cache);
	const query = {text: "match", regex: false, caseSensitive: false};
	assert.equal((await analyzer.search([0], query)).cachedFiles, 0);
	assert.equal((await analyzer.search([0], query)).cachedFiles, 1);
	const cacheDir = join(path, ".cache", "log-search-cache");
	await writeFile(join(path, ".cache", "other-tool.json"), "keep");
	await writeFile(join(cacheDir, "note.json"), "keep");
	const namedDirectory = "a".repeat(32) + ".json";
	await mkdir(join(cacheDir, namedDirectory));

	assert.equal(await cache.clear(), 1);
	assert.equal(await cache.clear(), 0);
	assert.deepEqual((await readdir(cacheDir)).sort(), [namedDirectory, "note.json"]);
	assert.equal(await readFile(join(path, ".cache", "other-tool.json"), "utf8"), "keep");
	assert.equal(await readFile(source, "utf8"), "match\n");
	const rebuilt = await analyzer.search([0], query);
	assert.deepEqual([rebuilt.cachedFiles, rebuilt.total], [0, 1]);
});

test("stores one JSON per MD5, preserves searches and reuses them across scopes and sessions", async (t) => {
	const path = await mkdtemp(join(tmpdir(), "log-search-cache-"));
	t.after(() => rm(path, {recursive: true, force: true}));
	const directory = createTestCacheDirectory(path);
	const source = ["skip\n中 error[1] Error[1]\nError1\n", "Error[1]\n"];
	const files = source.map(value => new Blob([value]));
	const open = () => new LogAnalyzer(files, createLogSearchCache(directory));
	const literal = {text: "Error[1]", regex: false, caseSensitive: false};
	const exact = {...literal, caseSensitive: true};
	const regex = {...literal, regex: true, caseSensitive: true};

	const single = await open().search([0], literal);
	assert.deepEqual([single.total, single.cachedFiles], [1, 0]);
	const unicode = {...literal, text: "中"};
	assert.equal((await open().search([0], unicode)).total, 1);
	const other = await open().search([0, 1], exact);
	assert.deepEqual([other.total, other.cachedFiles], [2, 0]);
	assert.equal((await open().search([0, 1], regex)).total, 1);

	const reopened = open();
	const all = await reopened.search([0, 1], literal);
	assert.deepEqual([all.total, all.cachedFiles], [2, 1]);
	assert.deepEqual((await open().search([0, 1], literal)).cachedFiles, 2);
	assert.deepEqual(await reopened.searchRows(all, 0, 20), [
		{fileId: 0, number: 2, text: "中 error[1] Error[1]", ranges: [[2, 10], [11, 19]]},
		{fileId: 1, number: 1, text: "Error[1]", ranges: [[0, 8]]},
	]);
	assert.deepEqual(await reopened.searchRows(all, 1, 1), [
		{fileId: 1, number: 1, text: "Error[1]", ranges: [[0, 8]]},
	]);
	assert.deepEqual((await reopened.page(0, 1, exact)).lines[1].ranges, [[11, 19]]);
	await assert.rejects(reopened.search([0], {...regex, text: "["}), /正则/);

	const cacheDir = join(path, ".cache", "log-search-cache");
	const filenames = source.map(value => createHash("md5").update(value).digest("hex") + ".json");
	assert.deepEqual((await readdir(cacheDir)).sort(), [...filenames].sort());
	const json = JSON.parse(await readFile(join(cacheDir, filenames[0]), "utf8"));
	assert.equal(json.searches.length, 4);
	assert.equal(json.searches[1].query.text, "中");
	const lastQuery = await reopened.search([0], regex);
	assert.equal((await reopened.searchRows(lastQuery, 0, 25))[0].number, 3);
	assert.deepEqual(json.searches[0], {query: literal, hits: {count: 1, runs: [2, 2]}});
	assert.equal((await new LogAnalyzer([new Blob(["changed"])], createLogSearchCache(directory)).search([0], literal)).cachedFiles, 0);
	assert.equal((await readdir(cacheDir)).length, 3);
});

test("rebuilds unreadable JSON and preserves blank-match results without empty highlights", async (t) => {
	const path = await mkdtemp(join(tmpdir(), "log-search-cache-"));
	t.after(() => rm(path, {recursive: true, force: true}));
	const cache = createLogSearchCache(createTestCacheDirectory(path));
	const file = new Blob(["😀hello\nbye"]);
	const analyzer = new LogAnalyzer([file], cache);
	const query = {text: "(?=.)", regex: true, caseSensitive: false};
	const dir = join(path, ".cache", "log-search-cache");
	await mkdir(dir, {recursive: true});
	await writeFile(join(dir, (await logMd5(file)) + ".json"), "{interrupted");
	const result = await analyzer.search([0], query);
	assert.equal(result.total, 2);
	assert.deepEqual((await analyzer.searchRows(result, 0, 1))[0].ranges, []);
});

test("parallel scans merge out-of-order UTF-8 chunks once and reuse the original cache", async t => {
	const path = await mkdtemp(join(tmpdir(), "log-search-parallel-"));
	t.after(() => rm(path, {recursive: true, force: true}));
	const cache = createLogSearchCache(createTestCacheDirectory(path));
	const files = [new Blob(["\uFEFF", "中😀\r\n".repeat(32_000), "中😀"])];
	const helper = new LogAnalyzer(files);
	const starts: number[] = [];
	const first = Promise.withResolvers<void>();
	const owner = new LogAnalyzer(files, cache, {
		width: 2,
		async run(task) {
			starts.push(task.firstLine);
			if (task.start === 0) await first.promise;
			const part = await helper.scanChunk(task);
			if (task.end === files[0].size) first.resolve();
			return part;
		},
	});
	const progress: number[] = [];
	const query = {text: "^中😀$", caseSensitive: true, regex: true};
	const search = await owner.search([0], query, percent => progress.push(percent));
	assert.deepEqual(starts, [1, 16_001, 32_001]);
	assert.equal(search.total, 32_001);
	assert.deepEqual(await cache.get(search.files[0].digest, query), {count: 32_001, runs: [1, 32_001]});
	assert.deepEqual((await owner.searchRows(search, 15999, 2)).map(row => row.number), [16000, 16001]);
	assert.equal(progress.at(-1), 100);
	assert.ok(progress.every((value, i) => !i || value > progress[i - 1]));
	assert.equal((await owner.search([0], query)).cachedFiles, 1);
	assert.equal(starts.length, 3);
});

test("a failed parallel scan leaves no partial cache and can be retried", async t => {
	const path = await mkdtemp(join(tmpdir(), "log-search-retry-"));
	t.after(() => rm(path, {recursive: true, force: true}));
	const cache = createLogSearchCache(createTestCacheDirectory(path));
	const files = [new Blob(["\n".repeat(16000), "last"])];
	const helper = new LogAnalyzer(files);
	let fail = true;
	const owner = new LogAnalyzer(files, cache, {
		width: 2,
		async run(task) {
			if (task.start && fail) throw new Error("读取中断");
			return helper.scanChunk(task);
		},
	});
	const query = {text: "last", caseSensitive: true, regex: false};
	await assert.rejects(owner.search([0], query), /读取中断/);
	assert.deepEqual(await readdir(path), []);
	fail = false;
	assert.equal((await owner.search([0], query)).total, 1);
});
