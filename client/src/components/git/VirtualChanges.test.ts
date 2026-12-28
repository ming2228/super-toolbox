import {test} from "node:test";
import assert from "node:assert/strict";
import {checkRange, filterChanges, toggleMatches} from "./VirtualChanges.tsx";
import type {WorkspaceFile} from "../../http/git";

test("search and toggle a subset of 100,000 changes without affecting hidden selections", () => {
	const files: WorkspaceFile[] = Array.from({length: 100_000}, (_, i) =>
		({path: `src/${i}.ts`, status: "M", staged: false, unstaged: true}));
	files[0] = {...files[0], status: "R", oldPath: "docs/99999.TS"};
	assert.equal(filterChanges(files, ""), files);
	const matches = filterChanges(files, "99999.ts");
	assert.deepEqual(matches, [files[0], files[99_999]]);
	const checked = ["src/42.ts", files[0].path];
	const next = toggleMatches(checked, matches, true);
	assert.deepEqual(next, ["src/42.ts", "src/0.ts", "src/99999.ts"]);
	assert.deepEqual(toggleMatches(next, matches, false), ["src/42.ts"]);
	assert.deepEqual(toggleMatches(next, [], false), next);
	assert.equal(toggleMatches([], files, true).length, files.length);
});

test("range selection includes both ends, preserves other checks and follows filtered order", () => {
	const files: WorkspaceFile[] = ["a","b","c","d","e"].map(path => ({path,status:"M",staged:false,unstaged:true}));
	assert.deepEqual(checkRange([],files,"b","d"),["b","c","d"]);
	assert.deepEqual(checkRange(["e","b"],files,"d","b"),["e","b","c","d"]);
	assert.deepEqual(checkRange([],files.filter(f=>f.path!=="c"),"b","d"),["b","d"]);
	assert.deepEqual(checkRange([],files,"gone","c"),["c"]);
	assert.deepEqual(checkRange(["d"],files,undefined,"d"),["d"]);
});
