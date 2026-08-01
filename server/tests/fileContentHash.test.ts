import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

let tmp: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "md5-"));
});

afterEach(() => {
	fs.rmSync(tmp, {recursive: true, force: true});
});

describe("md5File", () => {
	it("hashes file contents and changes when content changes", async () => {
		const {md5File} = await import("../src/utils/fileContentHash.js");
		const f = path.join(tmp, "a.bin");
		fs.writeFileSync(f, "hello");
		const h1 = await md5File(f);
		assert.equal(h1.length, 32);
		assert.equal(h1, h1.toLowerCase());
		fs.writeFileSync(f, "hello!");
		const h2 = await md5File(f);
		assert.notEqual(h1, h2);
	});
});
