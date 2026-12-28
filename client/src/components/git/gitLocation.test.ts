import assert from "node:assert/strict";
import {test} from "node:test";
import {displayPath, locationIssue, repoLocation} from "./gitLocation.ts";

test("relocation starts in the server-side parent, including volume roots", () => {
	const windows = String.raw`\\?\D:\work\旧目录`;
	assert.equal(displayPath(windows), "D:\\work\\旧目录");
	assert.deepEqual(repoLocation(windows), {parent:"D:\\work", name:"旧目录"});
	assert.deepEqual(repoLocation("C:\\repo"), {parent:"C:\\", name:"repo"});
	assert.deepEqual(repoLocation("/repo"), {parent:"/", name:"repo"});
	assert.deepEqual(repoLocation("/work/path\\name"), {parent:"/work", name:"path\\name"});
});

test("only structured Git directory errors trigger relocation", () => {
	assert.equal(locationIssue({reason:"GIT_REPO_MISSING"}), "missing");
	assert.equal(locationIssue({reason:"GIT_REPO_PERMISSION"}), "permission");
	assert.equal(locationIssue({reason:"unrelated"}), undefined);
	assert.equal(locationIssue("No such file or directory"), undefined);
	assert.equal(locationIssue(null), undefined);
});
