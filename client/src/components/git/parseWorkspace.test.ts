import {test} from "node:test";
import assert from "node:assert/strict";
import {parseWorkspace} from "./parseWorkspace.ts";

const oid = "a".repeat(40);
const headers = `# branch.oid ${oid}\0# branch.head main\0# branch.ab +? -?\0`;
const fields = `N... 100644 100644 100644 ${oid} ${oid}`;
const rename = `2 RM ${fields} R100  new\nname \0`;

test("preserves NUL-delimited paths and consumes rename and copy sources", () => {
	const result = parseWorkspace(headers + rename + "? old\tname\0" +
		`2 C. ${fields} C75 copy\0source\0` +
		`1 .M ${fields}  modified \n\0?  new file \0`);
	assert.deepEqual(result, {
		branch: "main", head: oid, untrackedCount: 1, conflicts: false,
		files: [
			{path: " new\nname ", oldPath: "? old\tname", status: "R", staged: true, unstaged: true},
			{path: "copy", status: "A", staged: true, unstaged: false},
			{path: " modified \n", status: "M", staged: false, unstaged: true},
			{path: " new file ", status: "A", staged: false, unstaged: true}
		]
	});
});

test("coalesces staged deletion and untracked replacement in Git order", () => {
	const result = parseWorkspace(headers + `1 D. ${fields} file\0` + `1 .D ${fields} gone\0? file\0`);
	assert.equal(result.untrackedCount, 1);
	assert.deepEqual(result.files, [
		{path: "file", status: "M", staged: true, unstaged: true},
		{path: "gone", status: "D", staged: false, unstaged: true}
	]);
});

test("handles detached HEAD, conflicts and an unborn branch", () => {
	const head = "b".repeat(64);
	const detached = `# branch.oid ${head}\0# branch.head (detached)\0`;
	const result = parseWorkspace(detached + `u UU N... 100644 100644 100644 100644 ${head} ${head} ${head} 文件\0`);
	assert.deepEqual(result, {
		head, branch: null, conflicts: true, untrackedCount: 0,
		files: [{path: "文件", status: "M", staged: true, unstaged: true}]
	});
	assert.deepEqual(parseWorkspace("# branch.oid (initial)\0# branch.head main\0"), {
		head: "", branch: "main", conflicts: false, untrackedCount: 0, files: []
	});
});

test("rejects malformed, ambiguous or incomplete output", () => {
	for (const raw of ["", "? file\0", "# branch.head main\0", ...[
		"? missing terminator", "? \0", "? \uFFFD\0", "unknown\0", "1 .M incomplete\0",
		rename, rename + "\0", `1 .M ${fields} \0`, "? duplicate\0? duplicate\0"
	].map(value => headers + value)]) {
		assert.throws(() => parseWorkspace(raw), /工作区状态|文件路径编码/);
	}
});

test("keeps all 100,000 untracked files", () => {
	const records = Array.from({length: 100_000}, (_, i) => `? dir/${i}\0`);
	const result = parseWorkspace(headers + records.join(""));
	assert.equal(result.files.length, records.length);
	assert.equal(result.untrackedCount, records.length);
	assert.equal(result.files.at(-1)?.path, "dir/99999");
});

test("distinguishes a changed gitlink from internal changes and unsupported transitions", () => {
	const link = "160000 160000 160000 " + oid + " " + oid;
	const {files} = parseWorkspace(headers +
		`1 .M SC.. ${link} nested/child one\0` +
		`1 .M S.MU ${link} dirty\0` +
		`1 D. S... 160000 000000 000000 ${oid} ${"0".repeat(40)} deleted\0`);
	assert.deepEqual(files[0].submodule, {head:oid, index:oid, modified:false, untracked:false});
	assert.equal(files[0].path, "nested/child one");
	assert.equal(files[1].submodule?.modified, true);
	assert.equal(files[1].submodule?.untracked, true);
	assert.equal(files[2].submodule?.head, "");
});
