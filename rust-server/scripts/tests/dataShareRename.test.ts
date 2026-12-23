import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {applyRenameSuffix} from "../core/utils/dataShareRename.ts";
import {
	EXCLUDED_SQLITE_FILES,
	MIGRATE_SQLITE_FILES,
	SHARE_CATEGORIES,
} from "../core/utils/dataShareTypes.ts";

describe("dataShare constants", () => {
	it("migrates only app-store.db and excludes lan-share and document dbs", () => {
		assert.deepEqual([...MIGRATE_SQLITE_FILES], ["app-store.db"]);
		assert.deepEqual([...EXCLUDED_SQLITE_FILES], ["media-meta.db", "reading-progress.db"]);
		assert.deepEqual([...SHARE_CATEGORIES], ["json", "sql", "redis", "cos", "mysql", "http"]);
	});
});

describe("applyRenameSuffix", () => {
	it("joins with a hyphen when suffix has no leading hyphen", () => {
		assert.equal(applyRenameSuffix("foo", "bak"), "foo-bak");
		assert.equal(applyRenameSuffix("foo", "  bak  "), "foo-bak");
	});

	it("does not add another hyphen when suffix already starts with one", () => {
		assert.equal(applyRenameSuffix("foo", "-bak"), "foo-bak");
	});

	it("rejects blank suffix", () => {
		assert.throws(() => applyRenameSuffix("foo", "   "), /请填写改名后缀/);
		assert.throws(() => applyRenameSuffix("foo", ""), /请填写改名后缀/);
	});
});
