import {describe, it} from "node:test";
import assert from "node:assert/strict";

describe("httpClientZip", () => {
	it("round-trips plaintext json inside a password zip", async () => {
		const {writeEncryptedZip, readImportBytes} = await import("../src/utils/httpClientZip.js");
		const bytes = await writeEncryptedZip(
			[{name: "a.json", text: '{"ok":true}'}],
			"123456"
		);
		const files = await readImportBytes(bytes, "123456");
		assert.equal(files.length, 1);
		assert.equal(files[0].filename, "a.json");
		assert.equal(JSON.parse(files[0].text).ok, true);
	});

	it("reads a raw json file without password", async () => {
		const {readImportBytes} = await import("../src/utils/httpClientZip.js");
		const files = await readImportBytes(new TextEncoder().encode('{"ok":1}'));
		assert.equal(files[0].filename, "import.json");
		assert.equal(JSON.parse(files[0].text).ok, 1);
	});
});
